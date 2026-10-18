package quota

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// SourceBifrost is the source that copies the Gateway's request logs.
const SourceBifrost = "bifrost"

const (
	// gatewayPageSize is the most logs Bifrost returns per /api/logs page.
	gatewayPageSize = 1000
	// gatewayLookback is how far before its cursor each poll starts reading
	// again. Bifrost writes a log shortly after the request starts but stamps
	// it with the start time, so a row can appear behind rows already read.
	gatewayLookback = 2 * time.Minute
	// maxRequestDuration bounds how long a request can stay in progress. A
	// processing log older than this is abandoned (Bifrost stopped mid-request)
	// and no longer holds the cursor back.
	maxRequestDuration = time.Hour
)

type gatewayClient struct {
	baseURL    string
	setupToken string
	http       *http.Client
}

// gatewayLog is the part of a Bifrost log entry Sextant keeps: identifiers
// and token counts, never content.
type gatewayLog struct {
	ID         string         `json:"id"`
	Timestamp  time.Time      `json:"timestamp"`
	Provider   string         `json:"provider"`
	Model      string         `json:"model"`
	Status     string         `json:"status"`
	Stream     bool           `json:"stream"`
	Latency    *float64       `json:"latency"`
	SessionID  *string        `json:"session_id"`
	Metadata   map[string]any `json:"metadata"`
	TokenUsage *gatewayUsage  `json:"token_usage"`
}

type gatewayUsage struct {
	PromptTokens        int64 `json:"prompt_tokens"`
	CompletionTokens    int64 `json:"completion_tokens"`
	PromptTokensDetails *struct {
		CachedReadTokens        int64 `json:"cached_read_tokens"`
		CachedWriteTokens       int64 `json:"cached_write_tokens"`
		CachedWriteTokenDetails *struct {
			CachedWriteTokens5m int64 `json:"cached_write_tokens_5m"`
			CachedWriteTokens1h int64 `json:"cached_write_tokens_1h"`
		} `json:"cached_write_token_details"`
	} `json:"prompt_tokens_details"`
}

// page returns up to gatewayPageSize logs that started at or after since,
// oldest first, skipping the first offset.
func (c *gatewayClient) page(ctx context.Context, since time.Time, offset int) ([]gatewayLog, error) {
	q := url.Values{
		"start_time": {since.UTC().Format(time.RFC3339Nano)},
		"order":      {"asc"},
		"limit":      {strconv.Itoa(gatewayPageSize)},
		"offset":     {strconv.Itoa(offset)},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(c.baseURL, "/")+"/api/logs?"+q.Encode(), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("X-Bifrost-Setup-Token", c.setupToken)
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return nil, fmt.Errorf("bifrost: HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var body struct {
		Logs []gatewayLog `json:"logs"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		return nil, fmt.Errorf("bifrost: decode logs: %w", err)
	}
	return body.Logs, nil
}

// pollGateway copies the Gateway's logs from its cursor onwards. The cursor
// moves to the newest log read, or to the oldest one still in progress so its
// final token counts are read once it completes.
func (s *Service) pollGateway(c *gatewayClient) pollFunc {
	return func(ctx context.Context, now time.Time) error {
		since := now.Add(-retention)
		cursor, err := s.store.cursor(ctx, SourceBifrost)
		if err != nil {
			return err
		}
		if !cursor.IsZero() {
			since = cursor.Add(-gatewayLookback)
		}
		var newest, oldestOpen time.Time
		for offset := 0; ; offset += gatewayPageSize {
			logs, err := c.page(ctx, since, offset)
			if err != nil {
				return err
			}
			if err := s.store.upsertGatewayLogs(ctx, logs); err != nil {
				return err
			}
			for _, l := range logs {
				if l.Timestamp.After(newest) {
					newest = l.Timestamp
				}
				open := l.Status == "processing" && now.Sub(l.Timestamp) < maxRequestDuration
				if open && (oldestOpen.IsZero() || l.Timestamp.Before(oldestOpen)) {
					oldestOpen = l.Timestamp
				}
			}
			if len(logs) < gatewayPageSize {
				break
			}
		}
		next := newest
		if !oldestOpen.IsZero() {
			next = oldestOpen
		}
		if next.IsZero() {
			return nil
		}
		return s.store.setCursor(ctx, SourceBifrost, next)
	}
}

// cursor returns where source resumes reading, or the zero time if it has
// never stored one.
func (s *store) cursor(ctx context.Context, source string) (time.Time, error) {
	var at time.Time
	err := s.pool.QueryRow(ctx, `SELECT resume_at FROM source_cursors WHERE source = $1`, source).Scan(&at)
	if errors.Is(err, pgx.ErrNoRows) {
		return time.Time{}, nil
	}
	return at, err
}

func (s *store) setCursor(ctx context.Context, source string, at time.Time) error {
	_, err := s.pool.Exec(ctx, `
		INSERT INTO source_cursors (source, resume_at) VALUES ($1, $2)
		ON CONFLICT (source) DO UPDATE SET resume_at = excluded.resume_at`, source, at)
	return err
}

// upsertGatewayLogs stores each log's Gateway columns under its request ID,
// replacing what an earlier read of the same log stored.
func (s *store) upsertGatewayLogs(ctx context.Context, logs []gatewayLog) error {
	// A batch is one transaction. Every source upserts requests in ID order,
	// so two batches touching the same rows can't deadlock.
	logs = slices.SortedFunc(slices.Values(logs), func(a, b gatewayLog) int { return strings.Compare(a.ID, b.ID) })
	var b pgx.Batch
	for _, l := range logs {
		var session, parent *string
		if l.SessionID != nil && *l.SessionID != "" {
			session = l.SessionID
		}
		// A Session can't be its own subagent; storing it would draw a cycle.
		if p, _ := l.Metadata["parent-session-id"].(string); p != "" && (session == nil || p != *session) {
			parent = &p
		}
		var prompt, output, read, write, write5m, write1h *int64
		if u := l.TokenUsage; u != nil {
			prompt, output = &u.PromptTokens, &u.CompletionTokens
			var r, w, w5, w1 int64
			if d := u.PromptTokensDetails; d != nil {
				r, w = d.CachedReadTokens, d.CachedWriteTokens
				if wd := d.CachedWriteTokenDetails; wd != nil {
					w5, w1 = wd.CachedWriteTokens5m, wd.CachedWriteTokens1h
				}
			}
			read, write, write5m, write1h = &r, &w, &w5, &w1
		}
		b.Queue(`
			INSERT INTO requests (request_id, at, status, provider, model, stream, latency_ms,
				session_id, parent_session_id, prompt_tokens, output_tokens,
				cache_read_tokens, cache_write_tokens, cache_write_5m_tokens, cache_write_1h_tokens)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
			ON CONFLICT (request_id) DO UPDATE SET
				at = excluded.at, status = excluded.status, provider = excluded.provider,
				model = excluded.model, stream = excluded.stream, latency_ms = excluded.latency_ms,
				session_id = excluded.session_id, parent_session_id = excluded.parent_session_id,
				prompt_tokens = excluded.prompt_tokens, output_tokens = excluded.output_tokens,
				cache_read_tokens = excluded.cache_read_tokens,
				cache_write_tokens = excluded.cache_write_tokens,
				cache_write_5m_tokens = excluded.cache_write_5m_tokens,
				cache_write_1h_tokens = excluded.cache_write_1h_tokens`,
			l.ID, l.Timestamp, l.Status, l.Provider, l.Model, l.Stream, l.Latency,
			session, parent, prompt, output, read, write, write5m, write1h)
	}
	return s.pool.SendBatch(ctx, &b).Close()
}
