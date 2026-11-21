package quota

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// UpstreamCopilot is the Upstream whose Quota is read from GitHub for a
// Copilot seat.
const UpstreamCopilot = "copilot"

// copilotWindow is the one Copilot allowance that binds: premium requests per
// calendar month. `chat` and `completions` are unlimited (`percent_remaining`
// 100, zero entitlement), so reporting them would only add flat 0% rows.
// The name is Sextant's, short enough for the Clients' fixed-width labels;
// GitHub calls the snapshot `premium_interactions`.
const (
	copilotWindow      = "premium"
	copilotSnapshotKey = "premium_interactions"
)

type copilotClient struct {
	baseURL string
	token   string
	http    *http.Client
}

type copilotUser struct {
	QuotaSnapshots map[string]struct {
		PercentRemaining *float64 `json:"percent_remaining"`
	} `json:"quota_snapshots"`
	// The reset is reported once at the top level. The per-snapshot
	// `quota_reset_at` is always 0.
	QuotaResetDate    string `json:"quota_reset_date"`     // YYYY-MM-DD
	QuotaResetDateUTC string `json:"quota_reset_date_utc"` // RFC 3339
}

// fetch polls GitHub's Copilot account endpoint and returns the premium
// requests window as a percentage used. The endpoint is the one GitHub's own
// Copilot clients use; it has no published contract.
func (c *copilotClient) fetch(ctx context.Context, now time.Time) ([]Sample, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(c.baseURL, "/")+"/copilot_internal/user", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Accept", "application/json")
	// GitHub rejects requests that don't look like a Copilot client.
	req.Header.Set("User-Agent", "GitHubCopilot/1.0")
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return nil, fmt.Errorf("copilot: HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var u copilotUser
	if err := json.NewDecoder(resp.Body).Decode(&u); err != nil {
		return nil, fmt.Errorf("copilot: decode response: %w", err)
	}

	snapshot, ok := u.QuotaSnapshots[copilotSnapshotKey]
	if !ok || snapshot.PercentRemaining == nil {
		return nil, missingWindows("copilot", []string{copilotWindow})
	}
	// Utilization is what's spent; the API reports what's left.
	used := 100 - *snapshot.PercentRemaining
	if used < 0 {
		used = 0
	}
	if used > 100 {
		used = 100
	}
	return []Sample{{
		Upstream:    UpstreamCopilot,
		Window:      copilotWindow,
		ObservedAt:  now,
		Utilization: used,
		ResetsAt:    copilotResetAt(u),
	}}, nil
}

// copilotResetAt parses the top-level reset instant, preferring the RFC 3339
// field and falling back to the date-only one at midnight UTC.
func copilotResetAt(u copilotUser) *time.Time {
	if u.QuotaResetDateUTC != "" {
		if t, err := time.Parse(time.RFC3339, u.QuotaResetDateUTC); err == nil {
			return &t
		}
	}
	if u.QuotaResetDate != "" {
		if t, err := time.Parse("2006-01-02", u.QuotaResetDate); err == nil {
			return &t
		}
	}
	return nil
}
