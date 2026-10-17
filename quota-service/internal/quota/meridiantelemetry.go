package quota

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// SourceMeridian is the source that copies Meridian's per-request telemetry
// and its cache_miss alerts.
const SourceMeridian = "meridian"

const (
	cursorMeridianRequests = "meridian-requests"
	cursorMeridianLogs     = "meridian-logs"
	// meridianPageSize is the most entries Meridian returns per call. It has
	// no offset, so a poll reads at most this many.
	meridianPageSize = 500
)

// meridianMetric is the part of a /telemetry/requests row Sextant keeps:
// identifiers, timings and token counts, never content. Timestamp is when
// the request completed, in epoch ms.
type meridianMetric struct {
	RequestID                string   `json:"requestId"`
	Timestamp                int64    `json:"timestamp"`
	Adapter                  *string  `json:"adapter"`
	RequestSource            *string  `json:"requestSource"`
	Model                    *string  `json:"model"`
	Mode                     *string  `json:"mode"`
	IsResume                 *bool    `json:"isResume"`
	IsPassthrough            *bool    `json:"isPassthrough"`
	LineageType              *string  `json:"lineageType"`
	SDKSessionID             *string  `json:"sdkSessionId"`
	Status                   *int     `json:"status"`
	Error                    *string  `json:"error"`
	ProfileID                *string  `json:"profileId"`
	RouteKind                *string  `json:"routeKind"`
	RouteAttempt             *int     `json:"routeAttempt"`
	QueueWaitMS              *float64 `json:"queueWaitMs"`
	TTFBMS                   *float64 `json:"ttfbMs"`
	UpstreamDurationMS       *float64 `json:"upstreamDurationMs"`
	TotalDurationMS          *float64 `json:"totalDurationMs"`
	InputTokens              *int64   `json:"inputTokens"`
	OutputTokens             *int64   `json:"outputTokens"`
	CacheReadInputTokens     *int64   `json:"cacheReadInputTokens"`
	CacheCreationInputTokens *int64   `json:"cacheCreationInputTokens"`
	CacheHitRate             *float64 `json:"cacheHitRate"`
}

// meridianLogEntry is one /telemetry/logs entry; Timestamp is when it was
// logged, in epoch ms.
type meridianLogEntry struct {
	Level     string `json:"level"`
	Category  string `json:"category"`
	Message   string `json:"message"`
	RequestID string `json:"requestId"`
	Timestamp int64  `json:"timestamp"`
}

type meridianTelemetryClient struct {
	baseURL string
	apiKey  string
	http    *http.Client
}

// get decodes GET path?query into out.
func (c *meridianTelemetryClient) get(ctx context.Context, path string, q url.Values, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(c.baseURL, "/")+path+"?"+q.Encode(), nil)
	if err != nil {
		return err
	}
	if c.apiKey != "" {
		req.Header.Set("x-api-key", c.apiKey)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("meridian %s: HTTP %d: %s", path, resp.StatusCode, strings.TrimSpace(string(body)))
	}
	if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
		return fmt.Errorf("meridian %s: decode: %w", path, err)
	}
	return nil
}

// recent returns path's entries from since (epoch ms, inclusive; 0 for
// none) onwards, newest first, at most meridianPageSize.
func recent[T any](ctx context.Context, c *meridianTelemetryClient, path string, extra url.Values, since int64) ([]T, error) {
	q := url.Values{"limit": {strconv.Itoa(meridianPageSize)}}
	for k, v := range extra {
		q[k] = v
	}
	if since > 0 {
		q.Set("since", strconv.FormatInt(since, 10))
	}
	var out []T
	err := c.get(ctx, path, q, &out)
	return out, err
}

// pollMeridian copies Meridian's telemetry rows and cache_miss alerts.
//
// Meridian keeps both in ring buffers (in memory by default) and appends in
// completion order, so each read starts at the newest entry the last poll
// saw, inclusive. While that entry is still in the buffer, nothing between
// the polls was lost; when it's gone, the buffer overflowed or Meridian
// restarted, and the poll is degraded to say so.
func (s *Service) pollMeridian(c *meridianTelemetryClient) pollFunc {
	return func(ctx context.Context, now time.Time) error {
		var gaps []string
		gap, err := s.copyMeridian(ctx, cursorMeridianRequests, "requests", func(since int64) ([]int64, error) {
			metrics, err := recent[meridianMetric](ctx, c, "/telemetry/requests", url.Values{"hops": {"1"}}, since)
			if err != nil {
				return nil, err
			}
			return timestamps(metrics, func(m meridianMetric) int64 { return m.Timestamp }), s.store.upsertMeridianMetrics(ctx, metrics)
		})
		if err != nil {
			return err
		}
		if gap != "" {
			gaps = append(gaps, gap)
		}
		gap, err = s.copyMeridian(ctx, cursorMeridianLogs, "logs", func(since int64) ([]int64, error) {
			// Unfiltered, so the newest entry seen is there to find even
			// when it wasn't a cache_miss alert.
			logs, err := recent[meridianLogEntry](ctx, c, "/telemetry/logs", nil, since)
			if err != nil {
				return nil, err
			}
			return timestamps(logs, func(l meridianLogEntry) int64 { return l.Timestamp }), s.store.upsertCacheMissAlerts(ctx, logs)
		})
		if err != nil {
			return err
		}
		if gap != "" {
			gaps = append(gaps, gap)
		}
		if len(gaps) > 0 {
			return &degradedError{errors.New("meridian: " + strings.Join(gaps, "; "))}
		}
		return nil
	}
}

func timestamps[T any](entries []T, at func(T) int64) []int64 {
	out := make([]int64, len(entries))
	for i, e := range entries {
		out[i] = at(e)
	}
	return out
}

// copyMeridian reads and stores one buffer from its cursor and moves the
// cursor to the newest entry read. It returns a description of the gap if
// entries may have been lost since the last poll.
func (s *Service) copyMeridian(ctx context.Context, cursorName, what string, read func(since int64) ([]int64, error)) (string, error) {
	cursor, err := s.store.cursor(ctx, cursorName)
	if err != nil {
		return "", err
	}
	var since int64
	if !cursor.IsZero() {
		since = cursor.UnixMilli()
	}
	stamps, err := read(since)
	if err != nil {
		return "", err
	}
	newest := slices.Max(append(stamps, since))
	if since == 0 || slices.Contains(stamps, since) {
		if newest == 0 {
			return "", nil
		}
		return "", s.store.setCursor(ctx, cursorName, time.UnixMilli(newest))
	}
	lostAfter := cursor.UTC().Format(time.RFC3339)
	if len(stamps) == 0 {
		// Nothing at all: Meridian restarted with an empty buffer. Start over
		// so the next poll reads whatever it records next.
		return what + " after " + lostAfter + " may be missing: Meridian restarted", s.store.deleteCursor(ctx, cursorName)
	}
	lostBefore := time.UnixMilli(slices.Min(stamps)).UTC().Format(time.RFC3339)
	return fmt.Sprintf("%s between %s and %s may be missing: Meridian's buffer overflowed or it restarted", what, lostAfter, lostBefore),
		s.store.setCursor(ctx, cursorName, time.UnixMilli(newest))
}

func (s *store) deleteCursor(ctx context.Context, source string) error {
	_, err := s.pool.Exec(ctx, `DELETE FROM source_cursors WHERE source = $1`, source)
	return err
}

// upsertMeridianMetrics stores each request's Meridian columns. A request
// Meridian routed to more than one profile has one row per hop, all under
// its request ID; the last hop is the one that answered.
func (s *store) upsertMeridianMetrics(ctx context.Context, metrics []meridianMetric) error {
	byID := map[string]meridianMetric{}
	for _, m := range metrics {
		if m.RequestID == "" {
			continue
		}
		if prev, ok := byID[m.RequestID]; ok && laterHop(prev, m) {
			continue
		}
		byID[m.RequestID] = m
	}
	var b pgx.Batch
	for _, id := range slices.Sorted(maps.Keys(byID)) {
		m := byID[id]
		b.Queue(`
			INSERT INTO requests (request_id, meridian_at, adapter, request_source, meridian_model, mode,
				is_resume, is_passthrough, lineage_type, sdk_session_id, meridian_status, meridian_error,
				profile_id, route_kind, queue_wait_ms, ttfb_ms, upstream_duration_ms, total_duration_ms,
				meridian_input_tokens, meridian_output_tokens, meridian_cache_read_tokens,
				meridian_cache_creation_tokens, meridian_cache_hit_rate)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23)
			ON CONFLICT (request_id) DO UPDATE SET
				meridian_at = excluded.meridian_at, adapter = excluded.adapter,
				request_source = excluded.request_source, meridian_model = excluded.meridian_model,
				mode = excluded.mode, is_resume = excluded.is_resume, is_passthrough = excluded.is_passthrough,
				lineage_type = excluded.lineage_type, sdk_session_id = excluded.sdk_session_id,
				meridian_status = excluded.meridian_status, meridian_error = excluded.meridian_error,
				profile_id = excluded.profile_id, route_kind = excluded.route_kind,
				queue_wait_ms = excluded.queue_wait_ms, ttfb_ms = excluded.ttfb_ms,
				upstream_duration_ms = excluded.upstream_duration_ms, total_duration_ms = excluded.total_duration_ms,
				meridian_input_tokens = excluded.meridian_input_tokens,
				meridian_output_tokens = excluded.meridian_output_tokens,
				meridian_cache_read_tokens = excluded.meridian_cache_read_tokens,
				meridian_cache_creation_tokens = excluded.meridian_cache_creation_tokens,
				meridian_cache_hit_rate = excluded.meridian_cache_hit_rate
			WHERE requests.meridian_at IS NULL OR requests.meridian_at <= excluded.meridian_at`,
			m.RequestID, time.UnixMilli(m.Timestamp), m.Adapter, m.RequestSource, m.Model, m.Mode,
			m.IsResume, m.IsPassthrough, m.LineageType, m.SDKSessionID, m.Status, m.Error,
			m.ProfileID, m.RouteKind, m.QueueWaitMS, m.TTFBMS, m.UpstreamDurationMS, m.TotalDurationMS,
			m.InputTokens, m.OutputTokens, m.CacheReadInputTokens, m.CacheCreationInputTokens, m.CacheHitRate)
	}
	return s.pool.SendBatch(ctx, &b).Close()
}

// laterHop reports whether hop a of a request came after hop b: by route
// attempt, then completion.
func laterHop(a, b meridianMetric) bool {
	attempt := func(m meridianMetric) int {
		if m.RouteAttempt == nil {
			return 0
		}
		return *m.RouteAttempt
	}
	if attempt(a) != attempt(b) {
		return attempt(a) > attempt(b)
	}
	return a.Timestamp > b.Timestamp
}

// cacheMissAlert returns the detail of a cache_miss alert, which Meridian
// logs as "<requestId> cache_miss: <detail>" in the token category.
func cacheMissAlert(l meridianLogEntry) (string, bool) {
	if l.Category != "token" || l.RequestID == "" {
		return "", false
	}
	return strings.CutPrefix(l.Message, l.RequestID+" cache_miss: ")
}

// upsertCacheMissAlerts stores the cache_miss alerts among logs, one per
// request, and nothing else from them.
func (s *store) upsertCacheMissAlerts(ctx context.Context, logs []meridianLogEntry) error {
	logs = slices.SortedStableFunc(slices.Values(logs), func(a, b meridianLogEntry) int { return strings.Compare(a.RequestID, b.RequestID) })
	var b pgx.Batch
	for _, l := range logs {
		detail, ok := cacheMissAlert(l)
		if !ok {
			continue
		}
		b.Queue(`
			INSERT INTO requests (request_id, cache_miss_alert_at, cache_miss_alert_level, cache_miss_alert)
			VALUES ($1, $2, $3, $4)
			ON CONFLICT (request_id) DO UPDATE SET
				cache_miss_alert_at = excluded.cache_miss_alert_at,
				cache_miss_alert_level = excluded.cache_miss_alert_level,
				cache_miss_alert = excluded.cache_miss_alert`,
			l.RequestID, time.UnixMilli(l.Timestamp), l.Level, detail)
	}
	return s.pool.SendBatch(ctx, &b).Close()
}
