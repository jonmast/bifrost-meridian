package quota

import (
	"context"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
)

const (
	// recentWindow is what last_30m's rates are averaged over.
	recentWindow  = 30 * time.Minute
	topModelCount = 3
)

type usageTotals struct {
	Calls            int64 `json:"calls"`
	Failures         int64 `json:"failures"`
	TotalTokens      int64 `json:"total_tokens"`
	InputTokens      int64 `json:"input_tokens"`
	CacheReadTokens  int64 `json:"cache_read_tokens"`
	CacheWriteTokens int64 `json:"cache_write_tokens"`
	OutputTokens     int64 `json:"output_tokens"`
}

// usageRate is requests and tokens per minute.
type usageRate struct {
	RPM float64 `json:"rpm"`
	TPM float64 `json:"tpm"`
}

type modelUsage struct {
	Model           string `json:"model"`
	Calls           int64  `json:"calls"`
	Tokens          int64  `json:"tokens"`
	InputTokens     int64  `json:"input_tokens"`
	CacheReadTokens int64  `json:"cache_read_tokens"`
}

type usageSummaryResponse struct {
	Since       time.Time             `json:"since"`
	GeneratedAt time.Time             `json:"generated_at"`
	Totals      usageTotals           `json:"totals"`
	Last30m     usageRate             `json:"last_30m"`
	TopModels   []modelUsage          `json:"top_models"`
	Sources     map[string]sourceView `json:"sources"`
}

// handleUsageSummary serves GET /v1/usage/summary[?since=]: totals over the
// Gateway requests that started at or after since, by default the start of
// today in TZ.
func (s *Service) handleUsageSummary(w http.ResponseWriter, r *http.Request) {
	now := s.now()
	local := now.In(s.loc)
	since := time.Date(local.Year(), local.Month(), local.Day(), 0, 0, 0, 0, s.loc)
	if v := r.URL.Query().Get("since"); v != "" {
		t, err := time.Parse(time.RFC3339, v)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "since must be RFC 3339"})
			return
		}
		since = t
	}
	totals, err := s.store.usageTotals(r.Context(), since)
	var recent usageTotals
	if err == nil {
		recent, err = s.store.usageTotals(r.Context(), now.Add(-recentWindow))
	}
	var models []modelUsage
	if err == nil {
		models, err = s.store.topModels(r.Context(), since)
	}
	if err != nil {
		s.log.Error("read usage", "error", err)
		http.Error(w, "database unavailable", http.StatusServiceUnavailable)
		return
	}
	minutes := recentWindow.Minutes()
	resp := usageSummaryResponse{
		Since:       since,
		GeneratedAt: now,
		Totals:      totals,
		Last30m:     usageRate{RPM: float64(recent.Calls) / minutes, TPM: float64(recent.TotalTokens) / minutes},
		TopModels:   models,
		Sources:     map[string]sourceView{},
	}
	view := s.sourceView(SourceBifrost)
	if s.cfg.BifrostURL == "" {
		msg := "the Gateway source is off: BIFROST_URL is unset"
		view.LastError = &msg
	}
	resp.Sources[SourceBifrost] = view
	writeJSON(w, http.StatusOK, resp)
}

// usageTotals sums the completed Gateway requests that started at or after
// since. A request still in progress has no token counts yet. One Meridian
// failed is a failure even if the Gateway logged it as a success.
func (s *store) usageTotals(ctx context.Context, since time.Time) (usageTotals, error) {
	var t usageTotals
	err := s.pool.QueryRow(ctx, `
		SELECT count(*), count(*) FILTER (WHERE status = 'error' OR meridian_status >= 400),
			coalesce(sum(prompt_tokens), 0), coalesce(sum(cache_read_tokens), 0),
			coalesce(sum(cache_write_tokens), 0), coalesce(sum(output_tokens), 0)
		FROM requests WHERE at >= $1 AND status IN ('success', 'error')`, since).
		Scan(&t.Calls, &t.Failures, &t.InputTokens, &t.CacheReadTokens, &t.CacheWriteTokens, &t.OutputTokens)
	t.TotalTokens = t.InputTokens + t.OutputTokens
	return t, err
}

// topModels returns the models with the most completed Gateway requests
// since since, ties broken by tokens.
func (s *store) topModels(ctx context.Context, since time.Time) ([]modelUsage, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT coalesce(model, ''), count(*) AS calls,
			coalesce(sum(prompt_tokens), 0) + coalesce(sum(output_tokens), 0) AS tokens,
			coalesce(sum(prompt_tokens), 0), coalesce(sum(cache_read_tokens), 0)
		FROM requests WHERE at >= $1 AND status IN ('success', 'error')
		GROUP BY model ORDER BY calls DESC, tokens DESC, model LIMIT $2`, since, topModelCount)
	if err != nil {
		return nil, err
	}
	models, err := pgx.CollectRows(rows, pgx.RowToStructByPos[modelUsage])
	if models == nil {
		models = []modelUsage{}
	}
	return models, err
}
