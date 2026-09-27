package quota_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

type projectedWindow struct {
	Utilization         float64    `json:"utilization"`
	ResetsAt            *time.Time `json:"resets_at"`
	ProjectedExhaustion *time.Time `json:"projected_exhaustion"`
	Verdict             *string    `json:"verdict"`
	Confidence          *string    `json:"confidence"`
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

func TestProjectionVerdicts(t *testing.T) {
	now := time.Date(2026, 9, 1, 12, 0, 0, 0, time.UTC)
	reset5h := now.Add(150 * time.Minute) // half the 5h window elapsed
	reset7d := now.Add(84 * time.Hour)    // half the 7d window elapsed
	// Fresh service, one sample per window: uniform basis, low confidence.
	// 5h at 80% after half the window burns fast; 7d at 20% is slow.
	h := start(t, dsnOnly(newDatabase(t)), meridianReturning(0.8, 0.2, reset5h, reset7d))
	h.eventually(t, hasWindows)

	windows := h.projections(t)
	fast, slow := windows["5h"], windows["7d"]
	if str(fast.Verdict) != "will_exhaust" || str(fast.Confidence) != "low" {
		t.Fatalf("5h verdict = %s, confidence = %s; want will_exhaust, low", str(fast.Verdict), str(fast.Confidence))
	}
	// Uniform pace: 80% in 150 min reaches 100% 37.5 min later.
	want := now.Add(37*time.Minute + 30*time.Second)
	if fast.ProjectedExhaustion == nil || !fast.ProjectedExhaustion.Equal(want) {
		t.Fatalf("5h projected_exhaustion = %v, want %v", fast.ProjectedExhaustion, want)
	}
	if !fast.ProjectedExhaustion.Before(reset5h) {
		t.Fatalf("5h projected_exhaustion %v not before resets_at %v", fast.ProjectedExhaustion, reset5h)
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
			h := start(t, dsnOnly(newDatabase(t)), meridianReturning(0.1, 0.3, now.Add(time.Hour), now.Add(84*time.Hour)))
			h.eventually(t, hasWindows)
			seedHistory(t, h, tc.priorDays)

			got := h.projections(t)["7d"]
			if str(got.Confidence) != tc.want {
				t.Fatalf("%d prior days: confidence = %s, want %s", tc.priorDays, str(got.Confidence), tc.want)
			}
			if got.Verdict == nil {
				t.Fatal("verdict missing")
			}
		})
	}
}

func TestProjectionUnderTwentySamplesIsLowConfidence(t *testing.T) {
	now := time.Date(2026, 9, 1, 12, 0, 0, 0, time.UTC)
	h := start(t, dsnOnly(newDatabase(t)), meridianReturning(0.1, 0.3, now.Add(time.Hour), now.Add(84*time.Hour)))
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
	if got := h.projections(t)["7d"]; str(got.Confidence) != "low" {
		t.Fatalf("confidence = %s, want low under 20 samples", str(got.Confidence))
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
		meridianReturning(0.1, 0.2, now.Add(time.Hour), now.Add(time.Hour)),
		openCodeGoReturning(50, 80, 10, resets), nil)
	h.eventuallyAll(t, func(u map[string]upstream) bool { return len(u["opencode-go"].Windows) == 3 })

	windows := h.projectionsFor(t, "opencode-go")
	weekly := windows["weekly"]
	// Uniform pace: 80% in 84h reaches 100% 21h later.
	if str(weekly.Verdict) != "will_exhaust" || str(weekly.Confidence) != "low" {
		t.Fatalf("weekly verdict = %s, confidence = %s", str(weekly.Verdict), str(weekly.Confidence))
	}
	if want := now.Add(21 * time.Hour); weekly.ProjectedExhaustion == nil || !weekly.ProjectedExhaustion.Equal(want) {
		t.Fatalf("weekly projected_exhaustion = %v, want %v", weekly.ProjectedExhaustion, want)
	}
	if monthly := windows["monthly"]; str(monthly.Verdict) != "on_track" || monthly.ProjectedExhaustion != nil {
		t.Fatalf("monthly verdict = %s, exhaustion = %v; want on_track, null", str(monthly.Verdict), monthly.ProjectedExhaustion)
	}
	// rolling is a sliding window: never projected.
	if rolling := windows["rolling"]; rolling.Verdict != nil || rolling.Confidence != nil || rolling.ProjectedExhaustion != nil {
		t.Fatalf("rolling = %+v, want no projection", rolling)
	}
}
