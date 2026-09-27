package quota

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// UpstreamClaude is the Upstream whose Quota is read from Meridian.
const UpstreamClaude = "claude"

// meridianWindows maps Meridian bucket types to our window names.
var meridianWindows = map[string]string{
	"five_hour": "5h",
	"seven_day": "7d",
}

type meridianClient struct {
	baseURL string
	apiKey  string
	http    *http.Client
}

type meridianQuota struct {
	Buckets []struct {
		Type        string   `json:"type"`
		Utilization *float64 `json:"utilization"` // 0..1 fraction
		ResetsAt    *int64   `json:"resetsAt"`    // epoch ms
	} `json:"buckets"`
}

// fetch polls Meridian GET /v1/usage/quota and returns one sample per known
// window, with utilization as a percentage.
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
	for _, b := range q.Buckets {
		window, ok := meridianWindows[b.Type]
		if !ok || b.Utilization == nil {
			continue
		}
		smp := Sample{Upstream: UpstreamClaude, Window: window, ObservedAt: now, Utilization: *b.Utilization * 100}
		if b.ResetsAt != nil {
			t := time.UnixMilli(*b.ResetsAt)
			smp.ResetsAt = &t
		}
		samples = append(samples, smp)
	}
	if len(samples) != len(meridianWindows) {
		return nil, errors.New("meridian: response lacks 5h and 7d utilization")
	}
	return samples, nil
}
