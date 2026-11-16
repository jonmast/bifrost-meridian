package quota_test

import (
	"strings"
	"testing"
	"time"
)

func TestFablePollStoresAllThreeWindows(t *testing.T) {
	h := startScheduled(t, &countingUpstream{body: usageJSON(
		&win{10, ptr(time.UnixMilli(1791136200289))},
		&win{24, ptr(time.UnixMilli(1791414000289))},
		&win{27, ptr(time.UnixMilli(1791414000289))})})

	claude := h.upstreamQuota(t, "claude")
	if claude.LastError != nil {
		t.Fatalf("last_error = %q, want null", *claude.LastError)
	}
	if len(claude.Windows) != 3 {
		t.Fatalf("windows = %+v, want 5h, 7d and 7d_fable", claude.Windows)
	}
	fable := claude.Windows["7d_fable"]
	if fable.Utilization != 27 {
		t.Errorf("7d_fable utilization = %v, want 27", fable.Utilization)
	}
	if want := time.UnixMilli(1791414000289); fable.ResetsAt == nil || !fable.ResetsAt.Equal(want) {
		t.Errorf("7d_fable resets_at = %v, want %v", fable.ResetsAt, want)
	}
}

func TestPollWithoutFableIsComplete(t *testing.T) {
	h := startScheduled(t, &countingUpstream{util: 0.2})

	claude := h.upstreamQuota(t, "claude")
	if claude.LastError != nil {
		t.Fatalf("last_error = %q, want null", *claude.LastError)
	}
	if len(claude.Windows) != 2 {
		t.Fatalf("windows = %+v, want 5h and 7d", claude.Windows)
	}
}

func TestNullFableUtilizationIsSkippedSilently(t *testing.T) {
	h := startScheduled(t, &countingUpstream{body: `{
		"five_hour":{"utilization":10,"resets_at":null},
		"seven_day":{"utilization":20,"resets_at":null},
		"limits":[{"kind":"weekly_scoped","percent":null,"resets_at":"2026-10-04T23:00:00Z",
			"scope":{"model":{"id":null,"display_name":"Fable"}}}]}`})

	claude := h.upstreamQuota(t, "claude")
	if claude.LastError != nil {
		t.Fatalf("last_error = %q, want null", *claude.LastError)
	}
	if _, ok := claude.Windows["7d_fable"]; ok {
		t.Fatalf("windows = %+v, want no 7d_fable", claude.Windows)
	}
}

func TestFableWithOneRequiredWindowIsDegraded(t *testing.T) {
	h := startScheduled(t, &countingUpstream{body: usageJSON(&win{10, nil}, nil, &win{27, nil})})

	claude := h.upstreamQuota(t, "claude")
	if len(claude.Windows) != 2 || claude.Windows["7d_fable"].Utilization != 27 {
		t.Fatalf("windows = %+v, want 5h and 7d_fable", claude.Windows)
	}
	assertLastErrorMentions(t, claude, "lacks 7d utilization")
	if strings.Contains(*claude.LastError, "fable") || strings.Contains(*claude.LastError, "5h") {
		t.Errorf("last_error = %q, want it to name only the missing 7d", *claude.LastError)
	}

	// Degraded: the next poll is one normal interval later.
	h.clock.Advance(interval)
	h.waitHits(t, 2)
}

func TestOnlyFableFailsAndBacksOff(t *testing.T) {
	h := startScheduled(t, &countingUpstream{body: usageJSON(nil, nil, &win{27, ptr(time.UnixMilli(1791414000289))})})

	claude := h.upstreamQuota(t, "claude")
	if len(claude.Windows) != 0 {
		t.Fatalf("windows = %+v, want none stored", claude.Windows)
	}
	assertLastErrorMentions(t, claude, "5h and 7d")
	if strings.Contains(*claude.LastError, "fable") {
		t.Errorf("last_error = %q, want it not to mention 7d_fable", *claude.LastError)
	}

	// A failure backs off to twice the interval.
	h.clock.Advance(interval)
	h.assertHits(t, 1)
	h.clock.Advance(interval)
	h.waitHits(t, 2)
}

func TestFableIsProjected(t *testing.T) {
	now := time.Date(2026, 9, 1, 12, 0, 0, 0, time.UTC)
	reset := now.Add(84 * time.Hour) // half the 7d window elapsed
	h := start(t, dsnOnly(newDatabase(t)), &countingUpstream{body: usageJSON(
		&win{10, ptr(now.Add(time.Hour))}, &win{20, &reset}, &win{80, &reset})})
	h.eventually(t, func(u upstream) bool { return len(u.Windows) == 3 })

	fable := h.projections(t)["7d_fable"]
	if str(fable.Verdict) != "will_exhaust" || str(fable.Confidence) != "low" {
		t.Fatalf("7d_fable verdict = %s, confidence = %s; want will_exhaust, low", str(fable.Verdict), str(fable.Confidence))
	}
	// Uniform damped pace: 80% at half time reaches 100% 0.1375 of the
	// window (23.1h) later.
	if want := now.Add(23*time.Hour + 6*time.Minute); fable.ProjectedExhaustion == nil || !fable.ProjectedExhaustion.Equal(want) {
		t.Fatalf("7d_fable projected_exhaustion = %v, want %v", fable.ProjectedExhaustion, want)
	}
}
