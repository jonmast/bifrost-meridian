package quota_test

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

type projectedWindow struct {
	Utilization           float64    `json:"utilization"`
	ResetsAt              *time.Time `json:"resets_at"`
	ProjectedExhaustion   *time.Time `json:"projected_exhaustion"`
	Verdict               *string    `json:"verdict"`
	Confidence            *string    `json:"confidence"`
	ElapsedFraction       *float64   `json:"elapsed_fraction"`
	ExpectedFraction      *float64   `json:"expected_fraction"`
	ProjectedUsedPercent  *float64   `json:"projected_used_percent"`
	NaiveProjectedPercent *float64   `json:"naive_projected_percent"`
	Basis                 *string    `json:"basis"`
	WindowSeconds         *int64     `json:"window_seconds"`
}

// unprojected reports whether every projection field of w is null.
func unprojected(w projectedWindow) bool {
	return w.ProjectedExhaustion == nil && w.Verdict == nil && w.Confidence == nil &&
		w.ElapsedFraction == nil && w.ExpectedFraction == nil && w.ProjectedUsedPercent == nil &&
		w.NaiveProjectedPercent == nil && w.Basis == nil && w.WindowSeconds == nil
}

func (h *harness) projections(t *testing.T) map[string]projectedWindow {
	t.Helper()
	return h.projectionsFor(t, "claude")
}

func (h *harness) projectionsFor(t *testing.T, name string) map[string]projectedWindow {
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
		Upstreams map[string]struct {
			Windows map[string]projectedWindow `json:"windows"`
		} `json:"upstreams"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	return body.Upstreams[name].Windows
}

// seedHistory stores four 7d samples a day, at 10/12/14/16 UTC (the same date in any US zone), on each of
// the `days` days before the harness clock's date, rising 1% per sample.
func seedHistory(t *testing.T, h *harness, days int) {
	t.Helper()
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, h.dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	today := h.clock.Now().Truncate(24 * time.Hour)
	var rows [][]any
	for d := days; d >= 1; d-- {
		for q := 0; q < 4; q++ {
			at := today.AddDate(0, 0, -d).Add(time.Duration(10+2*q) * time.Hour)
			rows = append(rows, []any{"claude", "7d", at, float64(len(rows)), nil})
		}
	}
	if _, err := conn.CopyFrom(ctx, pgx.Identifier{"samples"},
		[]string{"upstream", "window", "observed_at", "utilization", "resets_at"},
		pgx.CopyFromRows(rows)); err != nil {
		t.Fatal(err)
	}
}

func str(p *string) string {
	if p == nil {
		return "<nil>"
	}
	return *p
}

func num[T int64 | float64](p *T) string {
	if p == nil {
		return "<nil>"
	}
	return fmt.Sprint(*p)
}

func near(p *float64, want float64) bool {
	return p != nil && math.Abs(*p-want) <= 1e-9
}

func TestProjectionVerdicts(t *testing.T) {
	now := time.Date(2026, 9, 1, 12, 0, 0, 0, time.UTC)
	reset5h := now.Add(150 * time.Minute) // half the 5h window elapsed
	reset7d := now.Add(84 * time.Hour)    // half the 7d window elapsed
	// Fresh service, one sample per window: uniform basis, low confidence.
	// 5h at 80% after half the window burns fast; 7d at 20% is slow.
	h := start(t, dsnOnly(newDatabase(t)), claudeReturning(80, 20, reset5h, reset7d))
	h.eventually(t, hasWindows)

	windows := h.projections(t)
	fast, slow := windows["5h"], windows["7d"]
	if str(fast.Verdict) != "will_exhaust" || str(fast.Confidence) != "low" {
		t.Fatalf("5h verdict = %s, confidence = %s; want will_exhaust, low", str(fast.Verdict), str(fast.Confidence))
	}
	// Uniform damped pace: 80 / (0.5 + 0.05) per cycle, so the remaining 20%
	// takes 0.1375 of the 5h window, 41.25 min.
	want := now.Add(41*time.Minute + 15*time.Second)
	if fast.ProjectedExhaustion == nil || !fast.ProjectedExhaustion.Equal(want) {
		t.Fatalf("5h projected_exhaustion = %v, want %v", fast.ProjectedExhaustion, want)
	}
	if !fast.ProjectedExhaustion.Before(reset5h) {
		t.Fatalf("5h projected_exhaustion %v not before resets_at %v", fast.ProjectedExhaustion, reset5h)
	}
	// Uniform basis: the expected pace is the clock, so 80% at half time is
	// 160% on the naive clock ratio and 80 × 21/11 damped.
	if str(fast.Basis) != "uniform" || num(fast.ElapsedFraction) != "0.5" || num(fast.ExpectedFraction) != "0.5" ||
		!near(fast.ProjectedUsedPercent, 80.0*21/11) || num(fast.NaiveProjectedPercent) != "160" || num(fast.WindowSeconds) != "18000" {
		t.Fatalf("5h basis %s, elapsed %s, expected %s, projected %s, naive %s, window_seconds %s; want uniform, 0.5, 0.5, 152.73, 160, 18000",
			str(fast.Basis), num(fast.ElapsedFraction), num(fast.ExpectedFraction),
			num(fast.ProjectedUsedPercent), num(fast.NaiveProjectedPercent), num(fast.WindowSeconds))
	}
	if str(slow.Verdict) != "on_track" || str(slow.Confidence) != "low" || slow.ProjectedExhaustion != nil {
		t.Fatalf("7d = verdict %s, confidence %s, exhaustion %v; want on_track, low, null", str(slow.Verdict), str(slow.Confidence), slow.ProjectedExhaustion)
	}
}

func TestProjectionConfidenceGradesByDistinctDays(t *testing.T) {
	cases := []struct {
		priorDays int
		want      string
	}{
		{5, "low"},     // 6 days, 21 samples: past the floor, still low
		{6, "medium"},  // 7 days
		{19, "medium"}, // 20 days
		{20, "high"},   // 21 days
	}
	for _, tc := range cases {
		t.Run(fmt.Sprintf("days_%d", tc.priorDays+1), func(t *testing.T) {
			now := time.Date(2026, 9, 1, 12, 0, 0, 0, time.UTC)
			h := start(t, dsnOnly(newDatabase(t)), claudeReturning(10, 30, now.Add(time.Hour), now.Add(84*time.Hour)))
			h.eventually(t, hasWindows)
			seedHistory(t, h, tc.priorDays)

			got := h.projections(t)["7d"]
			if str(got.Confidence) != tc.want {
				t.Fatalf("%d prior days: confidence = %s, want %s", tc.priorDays, str(got.Confidence), tc.want)
			}
			if got.Verdict == nil {
				t.Fatal("verdict missing")
			}
			if str(got.Basis) != "profile" {
				t.Fatalf("%d prior days: basis = %s, want profile", tc.priorDays, str(got.Basis))
			}
		})
	}
}

func TestProjectionUnderTwentySamplesIsLowConfidence(t *testing.T) {
	now := time.Date(2026, 9, 1, 12, 0, 0, 0, time.UTC)
	h := start(t, dsnOnly(newDatabase(t)), claudeReturning(10, 30, now.Add(time.Hour), now.Add(84*time.Hour)))
	h.eventually(t, hasWindows)
	// Seed 8 samples spread over 8 days: 9 samples, 9 distinct days.
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, h.dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	for d := 1; d <= 8; d++ {
		if _, err := conn.Exec(ctx, `INSERT INTO samples (upstream, "window", observed_at, utilization) VALUES ('claude', '7d', $1, $2)`,
			now.AddDate(0, 0, -d), float64(10-d)); err != nil {
			t.Fatal(err)
		}
	}
	got := h.projections(t)["7d"]
	if str(got.Confidence) != "low" {
		t.Fatalf("confidence = %s, want low under 20 samples", str(got.Confidence))
	}
	if str(got.Basis) != "uniform" || got.ExpectedFraction == nil || num(got.ExpectedFraction) != num(got.ElapsedFraction) {
		t.Fatalf("basis = %s, expected %s, elapsed %s; want uniform with expected = elapsed under 20 samples",
			str(got.Basis), num(got.ExpectedFraction), num(got.ElapsedFraction))
	}
}

func TestProjectionForOpenCodeGoWindows(t *testing.T) {
	now := time.Date(2026, 9, 1, 12, 0, 0, 0, time.UTC)
	resets := [3]time.Time{
		now.Add(2 * time.Hour),
		now.Add(84 * time.Hour), // half the weekly window elapsed
		time.Date(2026, 9, 15, 12, 0, 0, 0, time.UTC),
	}
	h, _ := startBoth(t,
		claudeReturning(10, 20, now.Add(time.Hour), now.Add(time.Hour)),
		openCodeGoReturning(50, 80, 10, resets), nil)
	h.eventuallyAll(t, func(u map[string]upstream) bool { return len(u["opencode-go"].Windows) == 3 })

	windows := h.projectionsFor(t, "opencode-go")
	weekly := windows["weekly"]
	// Uniform damped pace: 80% at half time reaches 100% 0.1375 of the
	// window (23.1h) later.
	if str(weekly.Verdict) != "will_exhaust" || str(weekly.Confidence) != "low" {
		t.Fatalf("weekly verdict = %s, confidence = %s", str(weekly.Verdict), str(weekly.Confidence))
	}
	if want := now.Add(23*time.Hour + 6*time.Minute); weekly.ProjectedExhaustion == nil || !weekly.ProjectedExhaustion.Equal(want) {
		t.Fatalf("weekly projected_exhaustion = %v, want %v", weekly.ProjectedExhaustion, want)
	}
	if num(weekly.WindowSeconds) != "604800" {
		t.Fatalf("weekly window_seconds = %s, want 604800", num(weekly.WindowSeconds))
	}
	monthly := windows["monthly"]
	if str(monthly.Verdict) != "on_track" || monthly.ProjectedExhaustion != nil {
		t.Fatalf("monthly verdict = %s, exhaustion = %v; want on_track, null", str(monthly.Verdict), monthly.ProjectedExhaustion)
	}
	// The cycle is Aug 15 – Sep 15: 31 days, not a fixed 30.
	if num(monthly.WindowSeconds) != "2678400" {
		t.Fatalf("monthly window_seconds = %s, want 2678400", num(monthly.WindowSeconds))
	}
	// rolling is a sliding window: never projected.
	if rolling := windows["rolling"]; !unprojected(rolling) {
		t.Fatalf("rolling = %+v, want no projection", rolling)
	}
}

func TestProjectionInRefreshBody(t *testing.T) {
	h := startScheduled(t, &countingUpstream{util: 0.1})
	h.clock.Advance(time.Minute)
	now := h.clock.Now()
	// 5h half elapsed at 80%; 7d has no resets_at, so it has no cycle to project.
	h.stub.setBody(usageJSON(&win{80, ptr(now.Add(150 * time.Minute))}, &win{20, nil}, nil))

	_, raw := h.refresh(t, "?upstream=claude")
	var body struct {
		Upstreams map[string]struct {
			Windows map[string]projectedWindow `json:"windows"`
		} `json:"upstreams"`
	}
	if err := json.Unmarshal(raw, &body); err != nil {
		t.Fatal(err)
	}
	windows := body.Upstreams["claude"].Windows
	fast := windows["5h"]
	if str(fast.Verdict) != "will_exhaust" || str(fast.Basis) != "uniform" || num(fast.ElapsedFraction) != "0.5" ||
		!near(fast.ProjectedUsedPercent, 80.0*21/11) || num(fast.WindowSeconds) != "18000" {
		t.Fatalf("5h verdict %s, basis %s, elapsed %s, projected %s, window_seconds %s; want will_exhaust, uniform, 0.5, 152.73, 18000",
			str(fast.Verdict), str(fast.Basis), num(fast.ElapsedFraction), num(fast.ProjectedUsedPercent), num(fast.WindowSeconds))
	}
	if slow := windows["7d"]; !unprojected(slow) {
		t.Fatalf("7d without resets_at = %+v, want no projection", slow)
	}
}
