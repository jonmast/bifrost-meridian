package quota

import (
	"context"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
)

const (
	// retention is how long samples are kept.
	retention = 35 * 24 * time.Hour
	// pruneEvery is how often samples past retention are deleted.
	pruneEvery = 24 * time.Hour
)

type sampleView struct {
	Upstream    string     `json:"upstream"`
	Window      string     `json:"window"`
	ObservedAt  time.Time  `json:"observed_at"`
	Utilization float64    `json:"utilization"`
	ResetsAt    *time.Time `json:"resets_at"`
}

type historyResponse struct {
	Samples []sampleView `json:"samples"`
}

// handleHistory serves GET /v1/quota/history?upstream=&window=&since=: raw
// samples, oldest first. Every filter is optional; since is RFC 3339.
func (s *Service) handleHistory(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	var since time.Time
	if v := q.Get("since"); v != "" {
		t, err := time.Parse(time.RFC3339, v)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "since must be RFC 3339"})
			return
		}
		since = t
	}
	samples, err := s.store.history(r.Context(), q.Get("upstream"), q.Get("window"), since)
	if err != nil {
		s.log.Error("read history", "error", err)
		http.Error(w, "database unavailable", http.StatusServiceUnavailable)
		return
	}
	resp := historyResponse{Samples: make([]sampleView, len(samples))}
	for i, smp := range samples {
		resp.Samples[i] = sampleView(smp)
	}
	writeJSON(w, http.StatusOK, resp)
}

// history returns samples matching the non-empty filters, oldest first.
func (s *store) history(ctx context.Context, upstream, window string, since time.Time) ([]Sample, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT upstream, "window", observed_at, utilization, resets_at
		FROM samples
		WHERE ($1 = '' OR upstream = $1)
		  AND ($2 = '' OR "window" = $2)
		  AND observed_at >= $3
		ORDER BY observed_at, upstream, "window"`, upstream, window, since)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Sample, error) {
		var smp Sample
		err := r.Scan(&smp.Upstream, &smp.Window, &smp.ObservedAt, &smp.Utilization, &smp.ResetsAt)
		return smp, err
	})
}

// prune deletes samples observed and requests started before cutoff. A
// request only Meridian has reported goes by when Meridian saw it.
func (s *store) prune(ctx context.Context, cutoff time.Time) (int64, error) {
	samples, err := s.pool.Exec(ctx, `DELETE FROM samples WHERE observed_at < $1`, cutoff)
	if err != nil {
		return 0, err
	}
	requests, err := s.pool.Exec(ctx, `DELETE FROM requests WHERE at < $1
		OR (at IS NULL AND coalesce(meridian_at, cache_miss_alert_at) < $1)`, cutoff)
	return samples.RowsAffected() + requests.RowsAffected(), err
}

// pruneDaily deletes samples older than retention at startup and then every
// pruneEvery, until ctx is done.
func (s *Service) pruneDaily(ctx context.Context) {
	var next time.Time
	for ctx.Err() == nil {
		select {
		case <-ctx.Done():
			return
		case <-s.until(next):
		}
		now := s.now()
		n, err := s.store.prune(ctx, now.Add(-retention))
		if err != nil {
			if ctx.Err() == nil {
				s.log.Error("prune", "error", err)
			}
		} else {
			s.log.Info("pruned samples and requests", "deleted", n)
		}
		next = now.Add(pruneEvery)
	}
}
