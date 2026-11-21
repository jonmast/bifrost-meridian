package quota

import (
	"sort"
	"time"
)

// Projection of fixed-cycle Quota windows, ported from cpa-quota-api-extension
// (ADR 0004 there): the polled utilization supplies the level, the usage
// profile's per-occurrence rates supply the shape, and walking those rates
// over the cycle's calendar hours yields the expected fraction that replaces
// the naive wall-clock ratio.
//
// Unlike CPA, the profile is built from the rise in polled utilization between
// consecutive samples of a window, not from per-request token counts, and the
// observed pace is damped early in a cycle (projectionWarmup), where CPA
// extrapolates it as is.

const (
	basisProfile = "profile"
	basisUniform = "uniform"

	verdictOnTrack     = "on_track"
	verdictTight       = "tight"
	verdictWillExhaust = "will_exhaust"

	confidenceLow    = "low"
	confidenceMedium = "medium"
	confidenceHigh   = "high"

	// projectionMinRecords is the cold-start floor: below this many samples
	// the profile has no standing and the basis stays uniform.
	projectionMinRecords = 20

	// Confidence grades by distinct observed days, not sample counts. A week
	// earns medium; three weeks, enough to see both day types several times
	// over, earns high.
	confidenceMediumDays = 7
	confidenceHighDays   = 21

	// profileHistory is how far back samples feed the profile (the 35-day
	// sample retention).
	profileHistory = 35 * 24 * time.Hour

	// projectionWarmup is a pseudo-elapsed stretch of idle, in expected-fraction
	// units, added before the observed pace is extrapolated. It shrinks the pace
	// toward zero while little of the cycle is behind us, so an early burst
	// doesn't project to hundreds of percent, and fades out as the cycle fills.
	projectionWarmup = 0.05
)

// windowSpan returns the cycle start for a window given its reset instant.
// Windows absent from the map (e.g. Go's sliding `rolling`) are not projected.
var windowSpan = map[string]func(reset time.Time) time.Time{
	"5h":       func(r time.Time) time.Time { return r.Add(-5 * time.Hour) },
	"7d":       func(r time.Time) time.Time { return r.Add(-7 * 24 * time.Hour) },
	"7d_fable": func(r time.Time) time.Time { return r.Add(-7 * 24 * time.Hour) },
	"weekly":   func(r time.Time) time.Time { return r.Add(-7 * 24 * time.Hour) },
	"monthly":  func(r time.Time) time.Time { return r.AddDate(0, -1, 0) },
	// Copilot's premium requests reset each calendar month.
	"premium": func(r time.Time) time.Time { return r.AddDate(0, -1, 0) },
}

// uniformRates is the flat shape backing the uniform basis: it makes the
// expected fraction the elapsed fraction.
var uniformRates = func() [2][24]float64 {
	var rates [2][24]float64
	for d := range rates {
		for h := range rates[d] {
			rates[d][h] = 1
		}
	}
	return rates
}()

// usageProfile is a per-occurrence rate for each (day type, hour) cell plus
// the evidence counters that gate the basis and grade confidence.
type usageProfile struct {
	rates        [2][24]float64
	recordsSeen  int64
	distinctDays int
}

func (p *usageProfile) eligible() bool {
	return p.recordsSeen >= projectionMinRecords
}

func (p *usageProfile) confidence() string {
	switch {
	case p.distinctDays >= confidenceHighDays:
		return confidenceHigh
	case p.distinctDays >= confidenceMediumDays:
		return confidenceMedium
	default:
		return confidenceLow
	}
}

// windowProjection is where one window is headed.
type windowProjection struct {
	ElapsedFraction       float64
	ExpectedFraction      float64
	ProjectedUsedPercent  float64
	NaiveProjectedPercent float64
	ProjectedExhaustionAt *time.Time
	Verdict               string
	Confidence            string
	Basis                 string
	WindowSeconds         int64
}

func dayTypeIndexOf(local time.Time) int {
	if weekday := local.Weekday(); weekday == time.Saturday || weekday == time.Sunday {
		return 1
	}
	return 0
}

// buildUsageProfile builds one window's profile from its samples. Each
// consecutive pair contributes the rise in utilization, spread evenly over the
// interval's calendar hours. A drop in utilization, or a change of resets_at,
// marks a window reset: the pre-reset level is gone, so only the later
// sample's utilization (usage since the reset) counts, never a negative delta.
// Rates divide each cell's sum by its calendar occurrences over the covered
// span, so imbalanced weekday/weekend coverage cannot skew the shape.
func buildUsageProfile(samples []Sample, loc *time.Location) *usageProfile {
	if len(samples) == 0 {
		return nil
	}
	sorted := append([]Sample(nil), samples...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].ObservedAt.Before(sorted[j].ObservedAt) })

	profile := &usageProfile{recordsSeen: int64(len(sorted))}
	days := map[string]bool{}
	var sums [2][24]float64
	for i, smp := range sorted {
		days[smp.ObservedAt.In(loc).Format(time.DateOnly)] = true
		if i == 0 {
			continue
		}
		prev := sorted[i-1]
		from, delta := prev.ObservedAt, smp.Utilization-prev.Utilization
		if delta < 0 || !sameReset(prev.ResetsAt, smp.ResetsAt) {
			// Usage since the reset, attributed to the time after it when known.
			delta = smp.Utilization
			if r := prev.ResetsAt; r != nil && r.After(from) && r.Before(smp.ObservedAt) {
				from = *r
			}
		}
		if delta <= 0 {
			continue
		}
		spreadOver(&sums, from, smp.ObservedAt, delta, loc)
	}
	profile.distinctDays = len(days)

	occurrences := slotOccurrences(sorted[0].ObservedAt, sorted[len(sorted)-1].ObservedAt, loc)
	for d := range profile.rates {
		for h := range profile.rates[d] {
			if occurrences[d][h] > 0 {
				profile.rates[d][h] = sums[d][h] / occurrences[d][h]
			}
		}
	}
	return profile
}

// sameReset reports whether two samples belong to the same cycle. Vendors may
// jitter resets_at slightly between polls, so small differences are tolerated.
func sameReset(a, b *time.Time) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	d := a.Sub(*b)
	return d > -time.Minute && d < time.Minute
}

// spreadOver adds amount to sums, split across [from, to) in proportion to
// the time spent in each calendar hour.
func spreadOver(sums *[2][24]float64, from, to time.Time, amount float64, loc *time.Location) {
	total := to.Sub(from).Hours()
	if total <= 0 {
		local := to.In(loc)
		sums[dayTypeIndexOf(local)][local.Hour()] += amount
		return
	}
	for t := from; t.Before(to); {
		next := nextWallHour(t, loc)
		if next.After(to) {
			next = to
		}
		local := t.In(loc)
		sums[dayTypeIndexOf(local)][local.Hour()] += amount * next.Sub(t).Hours() / total
		t = next
	}
}

// slotOccurrences counts the (fractional) calendar hours of each slot in
// [from, to), the denominator of the per-occurrence rate. Walking real
// instants keeps DST days at their true 23/25 hour lengths.
func slotOccurrences(from, to time.Time, loc *time.Location) [2][24]float64 {
	var occurrences [2][24]float64
	for t := from; t.Before(to); {
		next := nextWallHour(t, loc)
		if next.After(to) {
			next = to
		}
		local := t.In(loc)
		occurrences[dayTypeIndexOf(local)][local.Hour()] += next.Sub(t).Hours()
		t = next
	}
	return occurrences
}

// nextWallHour is the first wall-clock hour boundary in loc after t.
func nextWallHour(t time.Time, loc *time.Location) time.Time {
	local := t.In(loc)
	next := time.Date(local.Year(), local.Month(), local.Day(), local.Hour(), 0, 0, 0, loc).Add(time.Hour)
	if !next.After(t) {
		// Defensive: never stall the walk on a pathological zone transition.
		next = t.Add(time.Hour)
	}
	return next
}

// integrateRates integrates the per-occurrence rate over [from, to) by walking
// the interval's calendar hours in loc, weighting partial hours by their
// elapsed fraction.
func integrateRates(rates *[2][24]float64, from, to time.Time, loc *time.Location) float64 {
	total := 0.0
	for t := from; t.Before(to); {
		next := nextWallHour(t, loc)
		if next.After(to) {
			next = to
		}
		local := t.In(loc)
		total += rates[dayTypeIndexOf(local)][local.Hour()] * next.Sub(t).Hours()
		t = next
	}
	return total
}

// projectedExhaustion walks the rates forward from `from` until `needed` more
// expected-consumption units accrue, returning the crossing instant, or nil
// when the cycle resets first.
func projectedExhaustion(rates *[2][24]float64, from, resetAt time.Time, loc *time.Location, needed float64) *time.Time {
	if needed <= 0 {
		crossing := from
		return &crossing
	}
	for t := from; t.Before(resetAt); {
		next := nextWallHour(t, loc)
		if next.After(resetAt) {
			next = resetAt
		}
		local := t.In(loc)
		rate := rates[dayTypeIndexOf(local)][local.Hour()]
		segment := rate * next.Sub(t).Hours()
		if segment >= needed && rate > 0 {
			crossing := t.Add(time.Duration(needed / rate * float64(time.Hour)))
			return &crossing
		}
		needed -= segment
		t = next
	}
	return nil
}

func verdictFor(projected float64) string {
	switch {
	case projected > 100:
		return verdictWillExhaust
	case projected >= 90:
		return verdictTight
	default:
		return verdictOnTrack
	}
}

// computeWindowProjection projects one window from its latest reading. It
// returns nil when the window has no fixed cycle or no reset instant. The
// uniform basis sets the expected fraction to the elapsed fraction; the
// projection is still damped by projectionWarmup, so it sits below the
// undamped naive clock ratio mid-cycle and meets it at the cycle's start and
// reset.
func computeWindowProjection(window string, used float64, resetsAt *time.Time, profile *usageProfile, now time.Time, loc *time.Location) *windowProjection {
	span, ok := windowSpan[window]
	if !ok || resetsAt == nil {
		return nil
	}
	resetAt := resetsAt.UTC()
	start := span(resetAt)
	clamped := now
	if clamped.Before(start) {
		clamped = start
	}
	if clamped.After(resetAt) {
		clamped = resetAt
	}
	elapsedFraction := float64(clamped.Sub(start)) / float64(resetAt.Sub(start))

	basis := basisUniform
	confidence := confidenceLow
	rates := &uniformRates
	expectedFraction := elapsedFraction
	// Below the record floor the basis is uniform and confidence stays low.
	if profile != nil && profile.eligible() {
		confidence = profile.confidence()
		if total := integrateRates(&profile.rates, start, resetAt, loc); total > 0 {
			basis = basisProfile
			rates = &profile.rates
			expectedFraction = integrateRates(&profile.rates, start, clamped, loc) / total
		}
	}

	// The level plus the rest of the cycle at the damped pace (usage per unit
	// of expected fraction). Near the reset this tends to the level itself.
	// When nothing was expected yet the pace is unknowable and the level
	// itself is reported.
	pace := used / (expectedFraction + projectionWarmup)
	projected := used
	if expectedFraction > 0 {
		projected = used + (1-expectedFraction)*pace
	}
	naive := used
	if elapsedFraction > 0 {
		naive = used / elapsedFraction
	}

	projection := &windowProjection{
		ElapsedFraction:       elapsedFraction,
		ExpectedFraction:      expectedFraction,
		ProjectedUsedPercent:  projected,
		NaiveProjectedPercent: naive,
		Verdict:               verdictFor(projected),
		Confidence:            confidence,
		Basis:                 basis,
		WindowSeconds:         int64(resetAt.Sub(start) / time.Second),
	}
	if projected > 100 && used > 0 {
		// Consumption is modeled as proportional to the expected-consumption
		// integral at the damped pace, so the remaining (100 − used) needs
		// (100 − used)/pace of the cycle's total; walk it forward from now.
		total := integrateRates(rates, start, resetAt, loc)
		needed := total * (100 - used) / pace
		projection.ProjectedExhaustionAt = projectedExhaustion(rates, clamped, resetAt, loc, needed)
	}
	return projection
}
