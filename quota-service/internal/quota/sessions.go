package quota

import (
	"context"
	"net/http"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
)

// Cache Miss classification of a request against the previous one in its
// Session, computed when a page is read and never stored.
const (
	classificationHit     = "hit"
	classificationMiss    = "miss"
	classificationNeutral = "neutral"
)

// Where a Session's cache TTL comes from. A request that writes to the cache
// says which TTL it wrote at (Claude Code picks 1h for main threads and 5m for
// subagents behind Meridian); a request that only reads refreshes the entry at
// the TTL it was last written with.
const (
	ttlSourceWrite     = "write"     // the newest request wrote to the cache
	ttlSourceInherited = "inherited" // from the Session's last write
	ttlSourceNone      = "none"      // the newest request used no cache
	ttlSourceUnknown   = "unknown"   // cache reads, but no write with a known TTL
)

const (
	defaultSessionLimit = 100
	maxSessionLimit     = 1000
)

// sessionRow is one completed request in a Session, as the session rules read it.
type sessionRow struct {
	At        time.Time
	RequestID string
	Model     string
	LatencyMS float64
	Prompt    int64
	Output    int64
	Read      int64
	Write     int64
	Write5m   int64
	Write1h   int64
}

// ttl is the cache TTL the row wrote at: the longest, since that entry is the
// last to go cold. Zero means it wrote nothing with a known TTL.
func (r sessionRow) ttl() time.Duration {
	switch {
	case r.Write1h > 0:
		return time.Hour
	case r.Write5m > 0:
		return 5 * time.Minute
	}
	return 0
}

// end is when the row's response finished, which is when its cache entry was
// last refreshed.
func (r sessionRow) end() time.Time {
	return r.At.Add(time.Duration(r.LatencyMS * float64(time.Millisecond)))
}

// cacheExpiry answers "is this Session still warm?". ExpiresAt is nil when
// TTLSource is none or unknown: neither means "expires now".
type cacheExpiry struct {
	ExpiresAt  *time.Time `json:"expires_at"`
	TTLSeconds int64      `json:"ttl_seconds"`
	TTLSource  string     `json:"ttl_source"`
	Expired    bool       `json:"expired"`
}

// deriveCacheExpiry is newest's end plus the TTL newest wrote at, or else the
// TTL of lastWrite, the Session's newest row with a known TTL (nil if none;
// it may be newest itself).
func deriveCacheExpiry(newest sessionRow, lastWrite *sessionRow, now time.Time) cacheExpiry {
	if newest.Read == 0 && newest.Write == 0 {
		return cacheExpiry{TTLSource: ttlSourceNone}
	}
	ttl, source := newest.ttl(), ttlSourceWrite
	if ttl == 0 && lastWrite != nil {
		ttl, source = lastWrite.ttl(), ttlSourceInherited
	}
	if ttl == 0 {
		return cacheExpiry{TTLSource: ttlSourceUnknown}
	}
	at := newest.end().Add(ttl).UTC()
	return cacheExpiry{ExpiresAt: &at, TTLSeconds: int64(ttl / time.Second), TTLSource: source, Expired: now.After(at)}
}

// cacheHitRate is cache reads over context tokens (input, cache reads and
// cache writes), or 0 with no context tokens.
func cacheHitRate(read, context int64) float64 {
	if context <= 0 {
		return 0
	}
	return float64(read) / float64(context)
}

type sourceView struct {
	LastError *string `json:"last_error"`
}

type sessionSummary struct {
	SessionID       string      `json:"session_id"`
	ParentSessionID string      `json:"parent_session_id,omitempty"`
	RequestCount    int64       `json:"request_count"`
	LastModel       string      `json:"last_model"`
	LastSeen        time.Time   `json:"last_seen"`
	CacheHitRate    float64     `json:"cache_hit_rate"`
	CacheExpiry     cacheExpiry `json:"cache_expiry"`
}

type sessionListResponse struct {
	Sessions []sessionSummary      `json:"sessions"`
	Sources  map[string]sourceView `json:"sources"`
}

type requestDetail struct {
	At                 time.Time `json:"at"`
	RequestID          string    `json:"request_id"`
	Model              string    `json:"model"`
	InputTokens        int64     `json:"input_tokens"`
	OutputTokens       int64     `json:"output_tokens"`
	CacheReadTokens    int64     `json:"cache_read_tokens"`
	CacheWriteTokens   int64     `json:"cache_write_tokens"`
	CacheWrite5mTokens int64     `json:"cache_write_5m_tokens"`
	CacheWrite1hTokens int64     `json:"cache_write_1h_tokens"`
	ContextTokens      int64     `json:"context_tokens"`
	LatencyMS          float64   `json:"latency_ms"`
	Classification     string    `json:"classification"`
}

type sessionDetailResponse struct {
	SessionID       string          `json:"session_id"`
	ParentSessionID string          `json:"parent_session_id,omitempty"`
	Children        []string        `json:"children"`
	CacheHitRate    float64         `json:"cache_hit_rate"`
	CacheExpiry     cacheExpiry     `json:"cache_expiry"`
	Requests        []requestDetail `json:"requests"`
}

// handleSessions serves GET /v1/sessions[?limit=]: the most recently active
// Sessions, newest first, and the health of each telemetry source.
func (s *Service) handleSessions(w http.ResponseWriter, r *http.Request) {
	limit := defaultSessionLimit
	if v := r.URL.Query().Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n <= 0 || n > maxSessionLimit {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "limit must be 1 to " + strconv.Itoa(maxSessionLimit)})
			return
		}
		limit = n
	}
	sessions, err := s.store.sessions(r.Context(), limit, s.now())
	if err != nil {
		s.log.Error("read sessions", "error", err)
		http.Error(w, "database unavailable", http.StatusServiceUnavailable)
		return
	}
	resp := sessionListResponse{Sessions: sessions, Sources: map[string]sourceView{}}
	s.mu.Lock()
	for _, src := range s.telemetry {
		var view sourceView
		if msg, ok := s.lastError[src.name]; ok {
			view.LastError = &msg
		}
		resp.Sources[src.name] = view
	}
	s.mu.Unlock()
	writeJSON(w, http.StatusOK, resp)
}

// handleSession serves GET /v1/sessions/{id}: one Session's requests, oldest
// first and classified, with the Session it was spawned from and the
// subagent Sessions spawned from it. Subagents are linked, never folded in:
// each has its own prompt cache.
func (s *Service) handleSession(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	rows, parent, err := s.store.sessionRows(r.Context(), id)
	if err == nil && len(rows) == 0 {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "no requests recorded for session " + id})
		return
	}
	var children []string
	if err == nil {
		children, err = s.store.childSessions(r.Context(), id)
	}
	if err != nil {
		s.log.Error("read session", "session", id, "error", err)
		http.Error(w, "database unavailable", http.StatusServiceUnavailable)
		return
	}

	resp := sessionDetailResponse{SessionID: id, ParentSessionID: parent, Children: children, Requests: make([]requestDetail, len(rows))}
	var read, context int64
	var lastWrite *sessionRow
	for i, row := range rows {
		classification := classificationNeutral
		if i > 0 {
			prev := rows[i-1]
			classification = classificationHit
			if row.Read < prev.Read+prev.Write {
				classification = classificationMiss
			}
		}
		resp.Requests[i] = requestDetail{
			At:                 row.At,
			RequestID:          row.RequestID,
			Model:              row.Model,
			InputTokens:        max(row.Prompt-row.Read-row.Write, 0),
			OutputTokens:       row.Output,
			CacheReadTokens:    row.Read,
			CacheWriteTokens:   row.Write,
			CacheWrite5mTokens: row.Write5m,
			CacheWrite1hTokens: row.Write1h,
			ContextTokens:      row.Prompt,
			LatencyMS:          row.LatencyMS,
			Classification:     classification,
		}
		read += row.Read
		context += row.Prompt
		if row.ttl() > 0 {
			lastWrite = &rows[i]
		}
	}
	resp.CacheHitRate = cacheHitRate(read, context)
	resp.CacheExpiry = deriveCacheExpiry(rows[len(rows)-1], lastWrite, s.now())
	writeJSON(w, http.StatusOK, resp)
}

// Sessions are built from completed requests only: one still in progress
// has no token counts yet, and a failed one says nothing about the cache.
const sessionRowColumns = `at, request_id, model, coalesce(latency_ms, 0),
	coalesce(prompt_tokens, 0), coalesce(output_tokens, 0),
	coalesce(cache_read_tokens, 0), coalesce(cache_write_tokens, 0),
	coalesce(cache_write_5m_tokens, 0), coalesce(cache_write_1h_tokens, 0)`

func scanSessionRow(row pgx.CollectableRow) (sessionRow, error) {
	var r sessionRow
	err := row.Scan(&r.At, &r.RequestID, &r.Model, &r.LatencyMS, &r.Prompt, &r.Output, &r.Read, &r.Write, &r.Write5m, &r.Write1h)
	return r, err
}

// sessionRows returns a Session's completed requests in order, and its
// parent as its newest request names it.
func (s *store) sessionRows(ctx context.Context, id string) ([]sessionRow, string, error) {
	rows, err := s.pool.Query(ctx, `SELECT `+sessionRowColumns+`
		FROM requests WHERE session_id = $1 AND status = 'success'
		ORDER BY at, request_id`, id)
	if err != nil {
		return nil, "", err
	}
	out, err := pgx.CollectRows(rows, scanSessionRow)
	if err != nil || len(out) == 0 {
		return out, "", err
	}
	var parent *string
	err = s.pool.QueryRow(ctx, `SELECT parent_session_id FROM requests
		WHERE session_id = $1 AND status = 'success'
		ORDER BY at DESC, request_id DESC LIMIT 1`, id).Scan(&parent)
	if parent == nil {
		return out, "", err
	}
	return out, *parent, err
}

// childSessions returns the Sessions spawned from id, in the order they started.
func (s *store) childSessions(ctx context.Context, id string) ([]string, error) {
	rows, err := s.pool.Query(ctx, `SELECT session_id FROM requests
		WHERE parent_session_id = $1 AND session_id IS NOT NULL AND status = 'success'
		GROUP BY session_id ORDER BY min(at), session_id`, id)
	if err != nil {
		return nil, err
	}
	children, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if children == nil {
		children = []string{}
	}
	return children, err
}

// sessions summarises the limit most recently active Sessions, newest first.
func (s *store) sessions(ctx context.Context, limit int, now time.Time) ([]sessionSummary, error) {
	rows, err := s.pool.Query(ctx, `
		WITH summary AS (
			SELECT session_id, count(*) AS requests, max(at) AS last_seen,
				coalesce(sum(cache_read_tokens), 0) AS read, coalesce(sum(prompt_tokens), 0) AS context
			FROM requests WHERE session_id IS NOT NULL AND status = 'success'
			GROUP BY session_id
			ORDER BY last_seen DESC, session_id
			LIMIT $1
		)
		SELECT summary.session_id, summary.requests, summary.last_seen, summary.read, summary.context,
			newest.*, last_write.cache_write_5m_tokens, last_write.cache_write_1h_tokens
		FROM summary
		CROSS JOIN LATERAL (
			SELECT coalesce(parent_session_id, ''), `+sessionRowColumns+`
			FROM requests r
			WHERE r.session_id = summary.session_id AND r.status = 'success'
			ORDER BY at DESC, request_id DESC LIMIT 1
		) newest
		LEFT JOIN LATERAL (
			SELECT coalesce(r.cache_write_5m_tokens, 0) AS cache_write_5m_tokens,
				coalesce(r.cache_write_1h_tokens, 0) AS cache_write_1h_tokens
			FROM requests r
			WHERE r.session_id = summary.session_id AND r.status = 'success'
				AND (r.cache_write_5m_tokens > 0 OR r.cache_write_1h_tokens > 0)
			ORDER BY at DESC, request_id DESC LIMIT 1
		) last_write ON true
		ORDER BY summary.last_seen DESC, summary.session_id`, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (sessionSummary, error) {
		var sum sessionSummary
		var read, context int64
		var newest sessionRow
		var write5m, write1h *int64
		err := row.Scan(&sum.SessionID, &sum.RequestCount, &sum.LastSeen, &read, &context, &sum.ParentSessionID,
			&newest.At, &newest.RequestID, &newest.Model, &newest.LatencyMS, &newest.Prompt, &newest.Output,
			&newest.Read, &newest.Write, &newest.Write5m, &newest.Write1h, &write5m, &write1h)
		if err != nil {
			return sum, err
		}
		var lastWrite *sessionRow
		if write5m != nil {
			lastWrite = &sessionRow{Write5m: *write5m, Write1h: *write1h}
		}
		sum.LastModel = newest.Model
		sum.CacheHitRate = cacheHitRate(read, context)
		sum.CacheExpiry = deriveCacheExpiry(newest, lastWrite, now)
		return sum, nil
	})
}
