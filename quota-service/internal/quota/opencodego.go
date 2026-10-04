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

// UpstreamOpenCodeGo is the Upstream whose Quota is read from opencode.ai.
const UpstreamOpenCodeGo = "opencode-go"

var openCodeGoWindows = []string{"rolling", "weekly", "monthly"}

type openCodeGoClient struct {
	baseURL string
	apiKey  string
	http    *http.Client
}

type openCodeGoUsage struct {
	Usage map[string]struct {
		Percent  *float64   `json:"percent"` // percent used, 0..100
		ResetsAt *time.Time `json:"resetsAt"`
	} `json:"usage"`
}

// fetch polls opencode.ai GET /zen/go/v1/usage and returns one sample per
// window that has a utilization, as a percentage, naming the rest in a
// *missingWindowsError.
func (c *openCodeGoClient) fetch(ctx context.Context, now time.Time) ([]Sample, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(c.baseURL, "/")+"/zen/go/v1/usage", nil)
	if err != nil {
		return nil, err
	}
	if c.apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+c.apiKey)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return nil, fmt.Errorf("opencode-go: HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var u openCodeGoUsage
	if err := json.NewDecoder(resp.Body).Decode(&u); err != nil {
		return nil, fmt.Errorf("opencode-go: decode response: %w", err)
	}

	samples := make([]Sample, 0, len(openCodeGoWindows))
	var missing []string
	for _, window := range openCodeGoWindows {
		w, ok := u.Usage[window]
		if !ok || w.Percent == nil {
			missing = append(missing, window)
			continue
		}
		samples = append(samples, Sample{
			Upstream:    UpstreamOpenCodeGo,
			Window:      window,
			ObservedAt:  now,
			Utilization: *w.Percent,
			ResetsAt:    w.ResetsAt,
		})
	}
	return samples, missingWindows("opencode-go", missing)
}
