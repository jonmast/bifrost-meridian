package quota_test

import (
	"strings"
	"testing"
	"time"
)

// A 5h window and no 7d window.
var only5h = usageJSON(&win{30, nil}, nil, nil)

// upstreamQuota reads one Upstream's current Quota.
func (h *schedHarness) upstreamQuota(t *testing.T, name string) upstream {
	t.Helper()
	return (&harness{api: h.api}).quota(t)[name]
}

func assertLastErrorMentions(t *testing.T, u upstream, want string) {
	t.Helper()
	if u.LastError == nil {
		t.Fatalf("last_error = null, want it to mention %s", want)
	}
	if !strings.Contains(*u.LastError, want) {
		t.Errorf("last_error = %q, want it to mention %s", *u.LastError, want)
	}
}

func TestDegradedClaudePollStoresPresentWindowsWithoutBackoff(t *testing.T) {
	h := startScheduled(t, &countingUpstream{body: only5h})

	claude := h.upstreamQuota(t, "claude")
	if len(claude.Windows) != 1 || claude.Windows["5h"].Utilization != 30 {
		t.Fatalf("windows = %+v, want only 5h at 30", claude.Windows)
	}
	assertLastErrorMentions(t, claude, "7d")
	if strings.Contains(*claude.LastError, "5h") {
		t.Errorf("last_error = %q, want it not to mention the present 5h", *claude.LastError)
	}

	// The next scheduled poll is one normal interval later, not backed off.
	h.clock.Advance(interval - time.Second)
	h.assertHits(t, 1)
	h.clock.Advance(time.Second)
	h.waitHits(t, 2)

	// Degraded polls never back off, however many there are in a row.
	h.settle()
	h.clock.Advance(interval)
	h.waitHits(t, 3)
}

func TestNullUtilizationCountsAsMissing(t *testing.T) {
	h := startScheduled(t, &countingUpstream{body: `{
		"five_hour":{"utilization":30,"resets_at":"2026-09-01T15:00:00Z"},
		"seven_day":{"utilization":null,"resets_at":"2026-09-05T15:00:00Z"}}`})

	claude := h.upstreamQuota(t, "claude")
	if len(claude.Windows) != 1 || claude.Windows["5h"].Utilization != 30 {
		t.Fatalf("windows = %+v, want only 5h at 30", claude.Windows)
	}
	assertLastErrorMentions(t, claude, "lacks 7d")
}

// Plans without a five-hour limit (Ultra) report only weekly windows.
func TestPollWithout5hIsComplete(t *testing.T) {
	for name, body := range map[string]string{
		"null utilization": `{"five_hour":{"utilization":null,"resets_at":null},"seven_day":{"utilization":40,"resets_at":null}}`,
		"null window":      `{"five_hour":null,"seven_day":{"utilization":40,"resets_at":null}}`,
		"absent window":    `{"seven_day":{"utilization":40,"resets_at":null}}`,
	} {
		t.Run(name, func(t *testing.T) {
			h := startScheduled(t, &countingUpstream{body: body})

			claude := h.upstreamQuota(t, "claude")
			if claude.LastError != nil {
				t.Fatalf("last_error = %q, want null", *claude.LastError)
			}
			if len(claude.Windows) != 1 || claude.Windows["7d"].Utilization != 40 {
				t.Fatalf("windows = %+v, want only 7d at 40", claude.Windows)
			}
		})
	}
}

func TestClaudePollWithNoKnownWindowFailsAndBacksOff(t *testing.T) {
	h := startScheduled(t, &countingUpstream{body: `{
		"five_hour":{"utilization":null,"resets_at":"2026-09-01T15:00:00Z"},
		"seven_day":null,
		"seven_day_opus":{"utilization":90,"resets_at":null}}`})

	claude := h.upstreamQuota(t, "claude")
	if len(claude.Windows) != 0 {
		t.Fatalf("windows = %+v, want none stored", claude.Windows)
	}
	assertLastErrorMentions(t, claude, "5h and 7d")

	// A failure backs off to twice the interval.
	h.clock.Advance(interval)
	h.assertHits(t, 1)
	h.clock.Advance(interval)
	h.waitHits(t, 2)
}

func TestDegradedOpenCodeGoPollStoresPresentWindowsWithoutBackoff(t *testing.T) {
	goStub := &countingUpstream{goFormat: true,
		body: `{"usage":{"rolling":{"percent":10},"weekly":{"percent":20},"monthly":{"percent":null}}}`}
	h := startScheduledBoth(t, &countingUpstream{util: 0.1}, goStub)

	g := h.upstreamQuota(t, "opencode-go")
	if len(g.Windows) != 2 || g.Windows["rolling"].Utilization != 10 || g.Windows["weekly"].Utilization != 20 {
		t.Fatalf("windows = %+v, want rolling at 10 and weekly at 20", g.Windows)
	}
	assertLastErrorMentions(t, g, "monthly")

	h.clock.Advance(interval - time.Second)
	h.settle()
	if got := goStub.hits.Load(); got != 1 {
		t.Fatalf("opencode.ai hits before interval = %d, want 1", got)
	}
	h.clock.Advance(time.Second)
	waitFor(t, "go poll one interval after a degraded one", func() bool { return goStub.hits.Load() == 2 })
}

func TestCompletePollAfterDegradedClearsLastError(t *testing.T) {
	stub := &countingUpstream{body: only5h}
	h := startScheduled(t, stub)
	assertLastErrorMentions(t, h.upstreamQuota(t, "claude"), "7d")

	stub.set(false, 0.5)
	h.clock.Advance(interval)
	h.waitHits(t, 2)
	claude := (&harness{api: h.api}).eventually(t, func(u upstream) bool { return u.LastError == nil })
	if len(claude.Windows) != 2 || claude.Windows["7d"].Utilization != 50 {
		t.Errorf("windows = %+v, want 5h and 7d at 50", claude.Windows)
	}
}

func TestDegradedRefreshIsNotFresh(t *testing.T) {
	stub := &countingUpstream{util: 0.1}
	h := startScheduled(t, stub)

	h.clock.Advance(time.Minute)
	stub.setBody(only5h)
	body, _ := h.refresh(t, "?upstream=claude")
	if body.Fresh {
		t.Error("degraded refresh: fresh = true, want false")
	}
	claude := body.Upstreams["claude"]
	assertLastErrorMentions(t, claude, "7d")
	if got := claude.Windows["5h"].Utilization; got != 30 {
		t.Errorf("5h utilization = %v, want the refreshed 30", got)
	}
	if got := claude.Windows["7d"].Utilization; got != 10 {
		t.Errorf("7d utilization = %v, want the earlier 10 still visible", got)
	}
}

func TestOpenCodeGoPollWithNoWindowFails(t *testing.T) {
	h := startScheduledBoth(t, &countingUpstream{util: 0.1}, &countingUpstream{goFormat: true, body: `{"usage":{}}`})

	g := h.upstreamQuota(t, "opencode-go")
	if len(g.Windows) != 0 {
		t.Fatalf("windows = %+v, want none stored", g.Windows)
	}
	assertLastErrorMentions(t, g, "rolling, weekly and monthly")
}
