package quota

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
)

// The profile seed is a day type × hour shape imported from CPA Manager Plus (import-cpa)
// that stands in for native history after cutover and fades out as native
// distinct days accumulate.

var dayTypeNames = [2]string{"weekday", "weekend"}

// dayTypeIndex maps a stored day type name to its profile row.
func dayTypeIndex(name string) (int, bool) {
	for i, n := range dayTypeNames {
		if n == name {
			return i, true
		}
	}
	return 0, false
}

// seedProfile is one Upstream's imported shape, normalized to 1 per day type.
type seedProfile struct {
	weights    [2][24]float64
	sourceDays int
}

func (s *store) seeds(ctx context.Context) (map[string]*seedProfile, error) {
	rows, err := s.pool.Query(ctx, `SELECT upstream, day_type, hour, weight, source_days FROM profile_seed`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	seeds := map[string]*seedProfile{}
	for rows.Next() {
		var upstream, dayType string
		var hour, sourceDays int
		var weight float64
		if err := rows.Scan(&upstream, &dayType, &hour, &weight, &sourceDays); err != nil {
			return nil, err
		}
		seed, ok := seeds[upstream]
		if !ok {
			seed = &seedProfile{}
			seeds[upstream] = seed
		}
		d, ok := dayTypeIndex(dayType)
		if !ok || hour < 0 || hour > 23 {
			continue
		}
		seed.weights[d][hour] = weight
		seed.sourceDays = sourceDays
	}
	return seeds, rows.Err()
}

// replaceSeed swaps an Upstream's seed rows for seed in one transaction.
func (s *store) replaceSeed(ctx context.Context, upstream string, seed *seedProfile, importedAt time.Time) error {
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `DELETE FROM profile_seed WHERE upstream = $1`, upstream); err != nil {
			return err
		}
		var rows [][]any
		for d, name := range dayTypeNames {
			for h, weight := range seed.weights[d] {
				rows = append(rows, []any{upstream, name, h, weight, importedAt, seed.sourceDays})
			}
		}
		_, err := tx.CopyFrom(ctx, pgx.Identifier{"profile_seed"},
			[]string{"upstream", "day_type", "hour", "weight", "imported_at", "source_days"},
			pgx.CopyFromRows(rows))
		return err
	})
}

// seedWeight is w = max(0, 1 − native_distinct_days/21).
func seedWeight(nativeDays int) float64 {
	return max(0, 1-float64(nativeDays)/confidenceHighDays)
}

// blendProfile returns w·seed + (1−w)·native and whether the seed still
// counts (w > 0). Both shapes are compared per day type, so native rates are
// normalized to 1 per day type first; a day type with no native usage takes
// the seed's shape. For confidence the seed adds its source days, capped
// below high while it counts; it has already passed the record floor.
func blendProfile(native *usageProfile, seed *seedProfile) (*usageProfile, bool) {
	nativeDays := 0
	if native != nil {
		nativeDays = native.distinctDays
	}
	w := seedWeight(nativeDays)
	if seed == nil || w == 0 {
		return native, false
	}

	blended := &usageProfile{
		recordsSeen:  projectionMinRecords,
		distinctDays: min(nativeDays+seed.sourceDays, confidenceHighDays-1),
	}
	if native != nil {
		blended.recordsSeen = max(native.recordsSeen, projectionMinRecords)
	}
	for d := range blended.rates {
		total := 0.0
		if native != nil {
			for _, r := range native.rates[d] {
				total += r
			}
		}
		for h := range blended.rates[d] {
			if total <= 0 {
				blended.rates[d][h] = seed.weights[d][h]
				continue
			}
			blended.rates[d][h] = w*seed.weights[d][h] + (1-w)*native.rates[d][h]/total
		}
	}
	return blended, true
}
