package quota

import (
	"context"
	"net/http"
	"sync"
)

type refreshResponse struct {
	quotaResponse
	Fresh bool `json:"fresh"`
}

// handleRefresh serves POST /v1/quota/refresh[?upstream=]: it polls the
// named Upstream (or all of them) now and returns the GET /v1/quota body.
// fresh is true only if every targeted Upstream was just polled completely.
func (s *Service) handleRefresh(w http.ResponseWriter, r *http.Request) {
	targets := s.quota
	if name := r.URL.Query().Get("upstream"); name != "" {
		targets = nil
		for _, src := range s.quota {
			if src.name == name {
				targets = []*source{src}
			}
		}
		if targets == nil {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "unknown upstream " + name})
			return
		}
	}

	// The poll is shared with other callers, so one client going away must not cancel it.
	ctx := context.WithoutCancel(r.Context())
	fresh := make([]bool, len(targets))
	var wg sync.WaitGroup
	for i, src := range targets {
		wg.Go(func() { fresh[i] = s.refresh(ctx, src) })
	}
	wg.Wait()

	resp, err := s.buildQuota(r.Context())
	if err != nil {
		s.log.Error("read samples", "error", err)
		http.Error(w, "database unavailable", http.StatusServiceUnavailable)
		return
	}
	all := true
	for _, f := range fresh {
		all = all && f
	}
	writeJSON(w, http.StatusOK, refreshResponse{quotaResponse: resp, Fresh: all})
}

// refresh polls src now, bypassing backoff, unless a poll is already in flight
// (joined) or src was polled within refreshMinGap (skipped). It reports
// whether a complete poll ran on this call's behalf.
func (s *Service) refresh(ctx context.Context, src *source) bool {
	err := s.poll(ctx, src, false, func() bool {
		return !src.lastPollAt.IsZero() && s.now().Sub(src.lastPollAt) < refreshMinGap
	})
	return err == nil
}
