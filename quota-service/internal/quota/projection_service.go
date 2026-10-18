package quota

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
)

// samplesSince returns every sample observed at or after since, grouped by
// "upstream/window".
func (s *store) samplesSince(ctx context.Context, since time.Time) (map[string][]Sample, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT upstream, "window", observed_at, utilization, resets_at
		FROM samples
		WHERE observed_at >= $1
		ORDER BY upstream, "window", observed_at`, since)
	if err != nil {
		return nil, err
	}
	samples, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (Sample, error) {
		var smp Sample
		err := r.Scan(&smp.Upstream, &smp.Window, &smp.ObservedAt, &smp.Utilization, &smp.ResetsAt)
		return smp, err
	})
	if err != nil {
		return nil, err
	}
	series := map[string][]Sample{}
	for _, smp := range samples {
		key := smp.Upstream + "/" + smp.Window
		series[key] = append(series[key], smp)
	}
	return series, nil
}

// attachProjections fills the projection fields on every projectable window,
// building each window's profile from its own sample history at query time.
func (s *Service) attachProjections(ctx context.Context, resp *quotaResponse, now time.Time) error {
	series, err := s.store.samplesSince(ctx, now.Add(-profileHistory))
	if err != nil {
		return err
	}
	seeds, err := s.store.seeds(ctx)
	if err != nil {
		return err
	}
	for name, up := range resp.Upstreams {
		for id, w := range up.Windows {
			profile, seeded := blendProfile(buildUsageProfile(series[name+"/"+id], s.loc), seeds[name])
			p := computeWindowProjection(id, w.Utilization, w.ResetsAt, profile, now, s.loc)
			if p == nil {
				continue
			}
			w.Seeded = seeded
			w.ProjectedExhaustion = p.ProjectedExhaustionAt
			w.Verdict = &p.Verdict
			w.Confidence = &p.Confidence
			w.ElapsedFraction = &p.ElapsedFraction
			w.ExpectedFraction = &p.ExpectedFraction
			w.ProjectedUsedPercent = &p.ProjectedUsedPercent
			w.NaiveProjectedPercent = &p.NaiveProjectedPercent
			w.Basis = &p.Basis
			w.WindowSeconds = &p.WindowSeconds
			up.Windows[id] = w
		}
	}
	return nil
}
