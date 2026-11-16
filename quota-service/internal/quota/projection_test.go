package quota

import (
	"math"
	"testing"
	"time"
)

// Ported from cpa-quota-api-extension's projection tests. The input changed
// from per-request token buckets to polled utilization samples.

// Fixed instants: the cycle is the calendar week 2026-08-31 (Monday) 00:00
// UTC → 2026-09-07 (Monday) 00:00 UTC.
var (
	cycleStart = time.Date(2026, 8, 31, 0, 0, 0, 0, time.UTC)
	cycleReset = time.Date(2026, 9, 7, 0, 0, 0, 0, time.UTC)
)

func project(used float64, profile *usageProfile, now time.Time) *windowProjection {
	reset := cycleReset
	return computeWindowProjection("7d", used, &reset, profile, now, time.UTC)
}

// hourlySamples synthesizes one sample per hour over the profile history
// ending at now, whose utilization rises by usageAt(hour) across each hour, so
// a constant usageAt yields exactly that per-occurrence rate.
func hourlySamples(now time.Time, loc *time.Location, usageAt func(local time.Time) float64) []Sample {
	var samples []Sample
	util := 0.0
	for t := now.Add(-profileHistory); !t.After(now); t = t.Add(time.Hour) {
		samples = append(samples, Sample{Upstream: "claude", Window: "7d", ObservedAt: t, Utilization: util})
		util += usageAt(t.In(loc))
	}
	return samples
}

func utcMinute(year int, month time.Month, day, hour, minute int) *time.Time {
	instant := time.Date(year, month, day, hour, minute, 0, 0, time.UTC)
	return &instant
}

func within(d, tolerance time.Duration) bool {
	if d < 0 {
		d = -d
	}
	return d <= tolerance
}

func TestUniformBasisDampsNaiveClockRatio(t *testing.T) {
	now := time.Date(2026, 9, 3, 12, 0, 0, 0, time.UTC) // half the cycle elapsed
	// At half time the damped pace is used / 0.55, so the projection is
	// used + 0.5 × used / 0.55 = used × 21/11.
	cases := []struct {
		name           string
		used           float64
		wantVerdict    string
		wantExhaustion *time.Time
	}{
		{"on track", 45, "on_track", nil},
		{"tight", 48, "tight", nil},
		{"naive 100 is damped below it", 50, "tight", nil},
		// 100% at 0.5 + 40 × 0.55 / 60 of the cycle: 145.6 h in.
		{"will exhaust", 60, "will_exhaust", utcMinute(2026, 9, 6, 1, 36)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			projection := project(tc.used, nil, now)
			if projection == nil {
				t.Fatal("projection = nil")
			}
			if projection.Basis != "uniform" || projection.Confidence != "low" {
				t.Fatalf("basis = %q, confidence = %q", projection.Basis, projection.Confidence)
			}
			if projection.ElapsedFraction != 0.5 {
				t.Fatalf("elapsed_fraction = %v, want 0.5", projection.ElapsedFraction)
			}
			if projection.ExpectedFraction != projection.ElapsedFraction {
				t.Fatalf("expected_fraction = %v, elapsed_fraction = %v; want exact equality", projection.ExpectedFraction, projection.ElapsedFraction)
			}
			if want := tc.used * 21 / 11; math.Abs(projection.ProjectedUsedPercent-want) > 1e-9 {
				t.Fatalf("projected = %v, want %v", projection.ProjectedUsedPercent, want)
			}
			if projection.NaiveProjectedPercent != tc.used*2 {
				t.Fatalf("naive = %v, want %v", projection.NaiveProjectedPercent, tc.used*2)
			}
			if projection.Verdict != tc.wantVerdict {
				t.Fatalf("verdict = %q, want %q", projection.Verdict, tc.wantVerdict)
			}
			if tc.wantExhaustion == nil {
				if projection.ProjectedExhaustionAt != nil {
					t.Fatalf("exhaustion = %v, want nil", projection.ProjectedExhaustionAt)
				}
			} else if projection.ProjectedExhaustionAt == nil || !within(projection.ProjectedExhaustionAt.Sub(*tc.wantExhaustion), time.Second) {
				t.Fatalf("exhaustion = %v, want %v", projection.ProjectedExhaustionAt, tc.wantExhaustion)
			}
		})
	}
}

func TestEarlyBurstIsDampedButSustainedPaceStillExhausts(t *testing.T) {
	reset := time.Date(2026, 9, 1, 17, 0, 0, 0, time.UTC)
	// 5% three minutes into a 5h window: the clock ratio says 500%.
	early := computeWindowProjection("5h", 5, &reset, nil, reset.Add(-5*time.Hour+3*time.Minute), time.UTC)
	if early == nil {
		t.Fatal("projection = nil")
	}
	if math.Abs(early.NaiveProjectedPercent-500) > 1e-9 {
		t.Fatalf("naive = %v, want 500 (raw clock ratio)", early.NaiveProjectedPercent)
	}
	// 5 + 0.99 × 5 / (0.01 + 0.05)
	if math.Abs(early.ProjectedUsedPercent-87.5) > 1e-9 || early.Verdict != "on_track" || early.ProjectedExhaustionAt != nil {
		t.Fatalf("early burst: projected = %v, verdict = %q, exhaustion = %v; want 87.5, on_track, nil",
			early.ProjectedUsedPercent, early.Verdict, early.ProjectedExhaustionAt)
	}

	// 50% two hours in (40% elapsed) is a pace that has had time to count.
	late := computeWindowProjection("5h", 50, &reset, nil, reset.Add(-3*time.Hour), time.UTC)
	if late == nil {
		t.Fatal("projection = nil")
	}
	// 50 + 0.6 × 50 / (0.4 + 0.05)
	if want := 50 + 0.6*50/0.45; math.Abs(late.ProjectedUsedPercent-want) > 1e-9 || late.Verdict != "will_exhaust" {
		t.Fatalf("sustained pace: projected = %v, verdict = %q; want %v, will_exhaust", late.ProjectedUsedPercent, late.Verdict, want)
	}
}

func TestProjectedExhaustionFollowsDampedPace(t *testing.T) {
	now := time.Date(2026, 9, 1, 18, 0, 0, 0, time.UTC) // 42 of 168 hours: a quarter elapsed
	projection := project(30, nil, now)
	if projection == nil || projection.Verdict != "will_exhaust" {
		t.Fatalf("projection = %#v, want will_exhaust", projection)
	}
	// Pace 30 / (0.25 + 0.05) = 100 per cycle, so 30 + 0.75 × 100 = 105.
	if math.Abs(projection.ProjectedUsedPercent-105) > 1e-9 {
		t.Fatalf("projected = %v, want 105", projection.ProjectedUsedPercent)
	}
	// The remaining 70% takes 0.7 of the cycle at that pace: 100% falls at
	// 0.95 of it, 159.6 h in, not at the clock ratio's 0.25 × 100/30.
	want := cycleStart.Add(time.Duration(0.95 * 168 * float64(time.Hour)))
	if projection.ProjectedExhaustionAt == nil || !within(projection.ProjectedExhaustionAt.Sub(want), time.Second) {
		t.Fatalf("exhaustion = %v, want %v", projection.ProjectedExhaustionAt, want)
	}
}

func TestNothingExpectedYetReportsTheLevel(t *testing.T) {
	// A weekday-workday profile and Monday 03:00: three hours into the cycle,
	// none of them expected to see use.
	profile := &usageProfile{recordsSeen: 20, distinctDays: 25}
	for hour := 9; hour < 17; hour++ {
		profile.rates[0][hour] = 1
	}
	projection := project(5, profile, cycleStart.Add(3*time.Hour))
	if projection == nil || projection.Basis != "profile" || projection.ExpectedFraction != 0 {
		t.Fatalf("projection = %#v, want profile basis with expected_fraction 0", projection)
	}
	if projection.ProjectedUsedPercent != 5 || projection.Verdict != "on_track" || projection.ProjectedExhaustionAt != nil {
		t.Fatalf("projected = %v, verdict = %q, exhaustion = %v; want 5, on_track, nil",
			projection.ProjectedUsedPercent, projection.Verdict, projection.ProjectedExhaustionAt)
	}
}

func TestVerdictThresholds(t *testing.T) {
	for projected, want := range map[float64]string{
		89.99:  "on_track",
		90:     "tight",
		100:    "tight",
		100.01: "will_exhaust",
	} {
		if got := verdictFor(projected); got != want {
			t.Errorf("verdictFor(%v) = %q, want %q", projected, got, want)
		}
	}
}

func TestExactlyHundredAtResetIsTight(t *testing.T) {
	// At the reset nothing of the cycle remains, so the projection is the level.
	projection := project(100, nil, cycleReset)
	if projection == nil || projection.ProjectedUsedPercent != 100 || projection.Verdict != "tight" || projection.ProjectedExhaustionAt != nil {
		t.Fatalf("projection = %#v, want projected 100, tight, no exhaustion", projection)
	}
}

func TestProjectionOmittedForSlidingAndResetlessWindows(t *testing.T) {
	now := time.Date(2026, 9, 3, 12, 0, 0, 0, time.UTC)
	reset := time.Date(2026, 9, 3, 15, 0, 0, 0, time.UTC)
	if p := computeWindowProjection("rolling", 40, &reset, nil, now, time.UTC); p != nil {
		t.Fatalf("rolling projection = %#v, want nil (sliding window)", p)
	}
	if p := computeWindowProjection("5h", 40, nil, nil, now, time.UTC); p != nil {
		t.Fatalf("5h without reset projection = %#v, want nil", p)
	}
	for _, id := range []string{"5h", "7d", "7d_fable", "weekly", "monthly"} {
		if p := computeWindowProjection(id, 40, &reset, nil, now, time.UTC); p == nil {
			t.Fatalf("%s projection missing", id)
		}
	}
}

// skewedProfile expects twice the consumption on weekday hours vs weekend
// hours, so its expected fraction visibly diverges from the clock.
func skewedProfile(seen int64, distinctDays int) *usageProfile {
	profile := &usageProfile{recordsSeen: seen, distinctDays: distinctDays}
	for hour := 0; hour < 24; hour++ {
		profile.rates[0][hour] = 2
		profile.rates[1][hour] = 1
	}
	return profile
}

func TestColdStartForcesUniformBasis(t *testing.T) {
	now := time.Date(2026, 9, 5, 0, 0, 0, 0, time.UTC) // Saturday 00:00: 5 of 7 days elapsed
	cases := []struct {
		name      string
		profile   *usageProfile
		wantBasis string
	}{
		{"at record floor", skewedProfile(20, 25), "profile"},
		{"cold start below record floor", skewedProfile(19, 25), "uniform"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			projection := project(40, tc.profile, now)
			if projection == nil {
				t.Fatal("projection = nil")
			}
			if projection.Basis != tc.wantBasis {
				t.Fatalf("basis = %q, want %q", projection.Basis, tc.wantBasis)
			}
			// Below the floor confidence is low whatever the day count.
			wantConfidence := map[string]string{"profile": "high", "uniform": "low"}[tc.wantBasis]
			if projection.Confidence != wantConfidence {
				t.Fatalf("confidence = %q, want %q", projection.Confidence, wantConfidence)
			}
			if tc.wantBasis == "uniform" {
				if projection.ExpectedFraction != projection.ElapsedFraction {
					t.Fatalf("uniform expected_fraction = %v, want elapsed_fraction %v", projection.ExpectedFraction, projection.ElapsedFraction)
				}
				e := 5.0 / 7.0
				if want := 40 + (1-e)*40/(e+projectionWarmup); math.Abs(projection.ProjectedUsedPercent-want) > 1e-9 {
					t.Fatalf("uniform projected = %v, want %v", projection.ProjectedUsedPercent, want)
				}
				return
			}
			// 120 weekday hours at rate 2 elapsed, of 240 weekday-hour units
			// + 48 weekend-hour units in the cycle.
			wantExpected := 240.0 / 288.0
			if math.Abs(projection.ExpectedFraction-wantExpected) > 1e-9 {
				t.Fatalf("expected_fraction = %v, want %v", projection.ExpectedFraction, wantExpected)
			}
		})
	}
}

func TestPerOccurrenceRatesNotDisplayWeights(t *testing.T) {
	// A perfectly flat schedule: the same usage every calendar hour. The
	// history still spans more weekday than weekend hours, so raw cell sums
	// are weekday-inflated; per-occurrence rates must cancel that imbalance
	// and reproduce the clock ratio.
	now := time.Date(2026, 9, 5, 0, 0, 0, 0, time.UTC) // Saturday 00:00
	samples := hourlySamples(now, time.UTC, func(time.Time) float64 { return 0.1 })
	profile := buildUsageProfile(samples, time.UTC)

	projection := project(40, profile, now)
	if projection == nil || projection.Basis != "profile" {
		t.Fatalf("projection = %#v, want profile basis", projection)
	}
	wantFlat := 5.0 / 7.0
	if math.Abs(projection.ExpectedFraction-wantFlat) > 1e-9 {
		t.Fatalf("expected_fraction = %v, want %v (flat schedule)", projection.ExpectedFraction, wantFlat)
	}

	// The wrong method: walk raw cell sums over the same cycle.
	var sums [2][24]float64
	for i := 1; i < len(samples); i++ {
		spreadOver(&sums, samples[i-1].ObservedAt, samples[i].ObservedAt, samples[i].Utilization-samples[i-1].Utilization, time.UTC)
	}
	displayWeight := integrateRates(&sums, cycleStart, now, time.UTC) / integrateRates(&sums, cycleStart, cycleReset, time.UTC)
	if math.Abs(displayWeight-wantFlat) < 0.05 {
		t.Fatalf("display-weight fraction = %v: fixture lost its weekday/weekend imbalance", displayWeight)
	}
}

func workdayUsage(local time.Time) float64 {
	if dayTypeIndexOf(local) == 0 && local.Hour() >= 9 && local.Hour() < 17 {
		return 1
	}
	return 0
}

func TestWeekdayConcentratedProfileBeatsClockMidWorkday(t *testing.T) {
	// Wednesday 13:00: 20 of the cycle's 40 working hours are behind us, but
	// only 61 of its 168 wall-clock hours.
	now := time.Date(2026, 9, 2, 13, 0, 0, 0, time.UTC)
	profile := buildUsageProfile(hourlySamples(now, time.UTC, workdayUsage), time.UTC)

	projection := project(40, profile, now)
	if projection == nil || projection.Basis != "profile" {
		t.Fatalf("projection = %#v, want profile basis", projection)
	}
	if math.Abs(projection.ExpectedFraction-0.5) > 1e-9 {
		t.Fatalf("expected_fraction = %v, want 0.5", projection.ExpectedFraction)
	}
	// 40 + 0.5 × 40 / 0.55
	if want := 40.0 * 21 / 11; math.Abs(projection.ProjectedUsedPercent-want) > 1e-9 {
		t.Fatalf("projected = %v, want %v", projection.ProjectedUsedPercent, want)
	}
	// The naive clock sees runaway pace; the profile knows it is a normal
	// workday and stays on_track.
	if projection.NaiveProjectedPercent <= 100 || projection.Verdict != "on_track" {
		t.Fatalf("naive = %v, verdict = %q", projection.NaiveProjectedPercent, projection.Verdict)
	}
	if projection.ProjectedExhaustionAt != nil {
		t.Fatalf("exhaustion = %v, want nil", projection.ProjectedExhaustionAt)
	}
}

func TestProjectedExhaustionWalksForwardThroughWorkingHours(t *testing.T) {
	now := time.Date(2026, 9, 2, 13, 0, 0, 0, time.UTC) // Wednesday 13:00
	profile := buildUsageProfile(hourlySamples(now, time.UTC, workdayUsage), time.UTC)

	projection := project(55, profile, now)
	if projection == nil || projection.Verdict != "will_exhaust" {
		t.Fatalf("projection = %#v, want will_exhaust", projection)
	}
	// Pace 55 / 0.55 = 100 per cycle: 55 + 0.5 × 100.
	if math.Abs(projection.ProjectedUsedPercent-105) > 1e-9 {
		t.Fatalf("projected = %v, want 105", projection.ProjectedUsedPercent)
	}
	// The remaining 45% is 0.45 of the cycle's 40 working hours: 18 hours,
	// 4 Wednesday, 8 Thursday, then 6 into Friday's workday; nights
	// contribute nothing.
	want := time.Date(2026, 9, 4, 15, 0, 0, 0, time.UTC)
	if projection.ProjectedExhaustionAt == nil || !within(projection.ProjectedExhaustionAt.Sub(want), 2*time.Second) {
		t.Fatalf("exhaustion = %v, want ~%v", projection.ProjectedExhaustionAt, want)
	}
}

func TestConfidenceGradedByDistinctDaysNotRecords(t *testing.T) {
	now := time.Date(2026, 9, 3, 12, 0, 0, 0, time.UTC)
	cases := []struct {
		days int
		want string
	}{{3, "low"}, {7, "medium"}, {20, "medium"}, {21, "high"}}
	for _, tc := range cases {
		profile := &usageProfile{recordsSeen: 10000, distinctDays: tc.days}
		profile.rates = uniformRates
		projection := project(40, profile, now)
		if projection == nil || projection.Confidence != tc.want {
			t.Fatalf("distinctDays %d: projection = %#v, want confidence %q", tc.days, projection, tc.want)
		}
	}
}

// New cases: profiles from utilization deltas.

func TestProfileCountsDistinctLocalDaysAndSamples(t *testing.T) {
	ny, err := time.LoadLocation("America/New_York")
	if err != nil {
		t.Fatal(err)
	}
	// 02:00 UTC is the previous evening in New York.
	samples := []Sample{
		{ObservedAt: time.Date(2026, 9, 1, 2, 0, 0, 0, time.UTC), Utilization: 1},
		{ObservedAt: time.Date(2026, 9, 1, 14, 0, 0, 0, time.UTC), Utilization: 2},
		{ObservedAt: time.Date(2026, 9, 1, 15, 0, 0, 0, time.UTC), Utilization: 3},
	}
	profile := buildUsageProfile(samples, ny)
	if profile.recordsSeen != 3 || profile.distinctDays != 2 {
		t.Fatalf("records = %d, days = %d; want 3, 2", profile.recordsSeen, profile.distinctDays)
	}
	if buildUsageProfile(nil, ny) != nil {
		t.Fatal("empty history should yield no profile")
	}
}

func TestProfileSpreadsDeltaAcrossHoursInLocalTime(t *testing.T) {
	ny, err := time.LoadLocation("America/New_York")
	if err != nil {
		t.Fatal(err)
	}
	// Tuesday 13:30 → 15:30 UTC is 09:30 → 11:30 in New York (EDT): 3% rise
	// lands 0.75 / 1.5 / 0.75 in local hours 9, 10, 11.
	samples := []Sample{
		{ObservedAt: time.Date(2026, 9, 1, 13, 30, 0, 0, time.UTC), Utilization: 10},
		{ObservedAt: time.Date(2026, 9, 1, 15, 30, 0, 0, time.UTC), Utilization: 13},
	}
	profile := buildUsageProfile(samples, ny)
	for hour, want := range map[int]float64{9: 1.5, 10: 1.5, 11: 1.5, 12: 0} {
		if got := profile.rates[0][hour]; math.Abs(got-want) > 1e-9 {
			t.Errorf("rate[weekday][%d] = %v, want %v", hour, got, want)
		}
	}
}

func TestProfileIgnoresResetDrops(t *testing.T) {
	resetA := time.Date(2026, 9, 1, 12, 0, 0, 0, time.UTC)
	resetB := resetA.Add(5 * time.Hour)
	// Rises 10 → 30 in hour 10, resets and reads 5 at 12:00, then rises to 8.
	samples := []Sample{
		{ObservedAt: time.Date(2026, 9, 1, 10, 0, 0, 0, time.UTC), Utilization: 10, ResetsAt: &resetA},
		{ObservedAt: time.Date(2026, 9, 1, 11, 0, 0, 0, time.UTC), Utilization: 30, ResetsAt: &resetA},
		{ObservedAt: time.Date(2026, 9, 1, 12, 0, 0, 0, time.UTC), Utilization: 5, ResetsAt: &resetB},
		{ObservedAt: time.Date(2026, 9, 1, 13, 0, 0, 0, time.UTC), Utilization: 8, ResetsAt: &resetB},
	}
	profile := buildUsageProfile(samples, time.UTC)
	for hour, want := range map[int]float64{10: 20, 11: 5, 12: 3} {
		if got := profile.rates[0][hour]; math.Abs(got-want) > 1e-9 {
			t.Errorf("rate[%d] = %v, want %v", hour, got, want)
		}
	}
	for d := range profile.rates {
		for h, r := range profile.rates[d] {
			if r < 0 {
				t.Fatalf("negative rate %v at [%d][%d]", r, d, h)
			}
		}
	}
}

func TestProfileTreatsResetsAtChangeAsReset(t *testing.T) {
	resetA := time.Date(2026, 9, 1, 12, 0, 0, 0, time.UTC)
	resetB := resetA.Add(5 * time.Hour)
	jitter := resetB.Add(2 * time.Second)
	// Utilization rises across a reset (20 → 25): only the 25 since the reset
	// counts. Seconds of resets_at jitter are the same cycle.
	samples := []Sample{
		{ObservedAt: time.Date(2026, 9, 1, 11, 0, 0, 0, time.UTC), Utilization: 20, ResetsAt: &resetA},
		{ObservedAt: time.Date(2026, 9, 1, 12, 0, 0, 0, time.UTC), Utilization: 25, ResetsAt: &resetB},
		{ObservedAt: time.Date(2026, 9, 1, 13, 0, 0, 0, time.UTC), Utilization: 27, ResetsAt: &jitter},
	}
	profile := buildUsageProfile(samples, time.UTC)
	if got := profile.rates[0][11]; got != 25 {
		t.Errorf("rate[11] = %v, want 25", got)
	}
	if got := profile.rates[0][12]; got != 2 {
		t.Errorf("rate[12] = %v, want 2", got)
	}
}

func TestResetUsageAttributedAfterResetInstant(t *testing.T) {
	reset := time.Date(2026, 9, 1, 12, 0, 0, 0, time.UTC)
	next := reset.Add(5 * time.Hour)
	// A three-hour gap spans the reset at 12:00; the 6% read at 13:00 was
	// all used after it.
	samples := []Sample{
		{ObservedAt: time.Date(2026, 9, 1, 10, 0, 0, 0, time.UTC), Utilization: 50, ResetsAt: &reset},
		{ObservedAt: time.Date(2026, 9, 1, 13, 0, 0, 0, time.UTC), Utilization: 6, ResetsAt: &next},
	}
	profile := buildUsageProfile(samples, time.UTC)
	for hour, want := range map[int]float64{10: 0, 11: 0, 12: 6} {
		if got := profile.rates[0][hour]; got != want {
			t.Errorf("rate[%d] = %v, want %v", hour, got, want)
		}
	}
}
