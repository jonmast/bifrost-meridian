package quota

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"
)

// UpstreamClaude is the Upstream whose Quota is read from Anthropic's OAuth
// usage endpoint with the Claude Login (ADR 0009).
const UpstreamClaude = "claude"

const (
	claudeUsagePath   = "/api/oauth/usage"
	claudeOAuthBeta   = "oauth-2025-04-20"
	claudeUserAgent   = "claude-cli/" + claudeCodeVersion + " (external, cli)"
	claudeCodeVersion = "2.1.296"
)

// fableModel matches the per-model weekly limit that becomes 7d_fable: the
// model's display name, with or without a "Claude" prefix.
var fableModel = regexp.MustCompile(`(?i)^(claude[\s_-]+)?fable$`)

type claudeClient struct {
	apiURL string
	login  *claudeLogin
	http   *http.Client
}

type claudeUsage struct {
	FiveHour *claudeWindow `json:"five_hour"`
	SevenDay *claudeWindow `json:"seven_day"`
	Limits   []claudeLimit `json:"limits"`
}

type claudeWindow struct {
	Utilization *float64   `json:"utilization"` // percent, 0..100
	ResetsAt    *time.Time `json:"resets_at"`
}

type claudeLimit struct {
	Kind     string     `json:"kind"`
	Percent  *float64   `json:"percent"`
	ResetsAt *time.Time `json:"resets_at"`
	Scope    *struct {
		Model *struct {
			ID          *string `json:"id"`
			DisplayName *string `json:"display_name"`
		} `json:"model"`
	} `json:"scope"`
}

// fetch reads GET /api/oauth/usage and returns a sample for 7d, and for 5h
// and 7d_fable when the plan has them, naming the missing windows in a
// *missingWindowsError when 7d is absent. 5h is optional because some plans
// (Ultra) have no five-hour limit; 7d_fable is optional and alone makes no
// usable poll. An access token the endpoint rejects is refreshed once and the
// call retried.
func (c *claudeClient) fetch(ctx context.Context, now time.Time) ([]Sample, error) {
	token, err := c.login.accessToken(ctx, now, "")
	if err != nil {
		return nil, err
	}
	resp, err := c.get(ctx, token)
	if err == nil && resp.StatusCode == http.StatusUnauthorized {
		resp.Body.Close()
		if token, err = c.login.accessToken(ctx, now, token); err != nil {
			return nil, err
		}
		resp, err = c.get(ctx, token)
	}
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return nil, fmt.Errorf("claude: HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var u claudeUsage
	if err := json.NewDecoder(resp.Body).Decode(&u); err != nil {
		return nil, fmt.Errorf("claude: decode response: %w", err)
	}

	var samples []Sample
	var missing []string
	for _, w := range []struct {
		name string
		w    *claudeWindow
	}{{"5h", u.FiveHour}, {"7d", u.SevenDay}} {
		if w.w == nil || w.w.Utilization == nil {
			missing = append(missing, w.name)
			continue
		}
		samples = append(samples, Sample{Upstream: UpstreamClaude, Window: w.name, ObservedAt: now, Utilization: *w.w.Utilization, ResetsAt: w.w.ResetsAt})
	}
	if len(samples) == 0 {
		return nil, missingWindows("claude", missing)
	}
	if u.SevenDay != nil && u.SevenDay.Utilization != nil {
		missing = nil
	}
	if l := u.fable(); l != nil {
		samples = append(samples, Sample{Upstream: UpstreamClaude, Window: "7d_fable", ObservedAt: now, Utilization: *l.Percent, ResetsAt: l.ResetsAt})
	}
	return samples, missingWindows("claude", missing)
}

func (c *claudeClient) get(ctx context.Context, token string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(c.apiURL, "/")+claudeUsagePath, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("anthropic-beta", claudeOAuthBeta)
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", claudeUserAgent)
	return c.http.Do(req)
}

// fable returns the weekly limit scoped to Fable, if it has a utilization.
// Other per-model limits are deliberately ignored.
func (u claudeUsage) fable() *claudeLimit {
	for i, l := range u.Limits {
		if l.Kind != "weekly_scoped" || l.Percent == nil || l.Scope == nil || l.Scope.Model == nil {
			continue
		}
		name := l.Scope.Model.DisplayName
		if name == nil || strings.TrimSpace(*name) == "" {
			name = l.Scope.Model.ID
		}
		if name != nil && fableModel.MatchString(strings.TrimSpace(*name)) {
			return &u.Limits[i]
		}
	}
	return nil
}
