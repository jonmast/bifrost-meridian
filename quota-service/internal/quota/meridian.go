package quota

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"
)

// UpstreamClaude is the Upstream whose Quota is read from Meridian.
const UpstreamClaude = "claude"

// meridianWindows maps Meridian bucket types to our window names, in order.
var meridianWindows = []struct{ bucket, window string }{
	{"five_hour", "5h"},
	{"seven_day", "7d"},
}

type meridianClient struct {
	baseURL string
	apiKey  string
	http    *http.Client
}

type meridianQuota struct {
	Buckets []meridianBucket `json:"buckets"`
}

type meridianBucket struct {
	Type        string   `json:"type"`
	Utilization *float64 `json:"utilization"` // 0..1 fraction
	ResetsAt    *int64   `json:"resetsAt"`    // epoch ms
}

// fetch polls Meridian GET /v1/usage/quota and returns one sample per known
// window that has a utilization, as a percentage, naming the rest in a
// *missingWindowsError.
func (m *meridianClient) fetch(ctx context.Context, now time.Time) ([]Sample, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(m.baseURL, "/")+"/v1/usage/quota", nil)
	if err != nil {
		return nil, err
	}
	if m.apiKey != "" {
		req.Header.Set("x-api-key", m.apiKey)
	}
	resp, err := m.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return nil, fmt.Errorf("meridian: HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var q meridianQuota
	if err := json.NewDecoder(resp.Body).Decode(&q); err != nil {
		return nil, fmt.Errorf("meridian: decode response: %w", err)
	}

	var samples []Sample
	var missing []string
	for _, mw := range meridianWindows {
		i := slices.IndexFunc(q.Buckets, func(b meridianBucket) bool { return b.Type == mw.bucket && b.Utilization != nil })
		if i < 0 {
			missing = append(missing, mw.window)
			continue
		}
		b := q.Buckets[i]
		smp := Sample{Upstream: UpstreamClaude, Window: mw.window, ObservedAt: now, Utilization: *b.Utilization * 100}
		if b.ResetsAt != nil {
			t := time.UnixMilli(*b.ResetsAt)
			smp.ResetsAt = &t
		}
		samples = append(samples, smp)
	}
	return samples, missingWindows("meridian", missing)
}
