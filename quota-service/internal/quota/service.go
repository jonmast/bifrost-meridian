// Package quota is the Quota Service: it polls Quota from each Upstream,
// stores samples in Postgres and serves them over HTTP.
package quota

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"sync"
	"time"
)

// Clock returns the current time. Injected so tests can control staleness.
type Clock func() time.Time

// Options are the Service's injectable dependencies. Zero values mean real ones.
type Options struct {
	Clock Clock
	// After waits for a duration, like time.After. Injected with Clock so
	// tests can drive poll intervals.
	After      func(time.Duration) <-chan time.Time
	HTTPClient *http.Client
	Logger     *slog.Logger
	// Location sets the day type and hour for projection profiles; nil means time.Local (TZ).
	Location *time.Location
}

// Service is the Quota Service: poller plus HTTP API over one store.
type Service struct {
	cfg      Config
	now      Clock
	log      *slog.Logger
	store    *store
	after    func(time.Duration) <-chan time.Time
	fetchers map[string]fetcher
	loc      *time.Location

	mu        sync.Mutex
	lastError map[string]string
}

// New connects to Postgres and applies migrations.
func New(ctx context.Context, cfg Config, opts Options) (*Service, error) {
	if opts.Clock == nil {
		opts.Clock = time.Now
	}
	if opts.After == nil {
		opts.After = time.After
	}
	if opts.HTTPClient == nil {
		opts.HTTPClient = &http.Client{Timeout: 30 * time.Second}
	}
	if opts.Logger == nil {
		opts.Logger = slog.Default()
	}
	if opts.Location == nil {
		opts.Location = time.Local
	}
	st, err := openStore(ctx, cfg.DatabaseURL)
	if err != nil {
		return nil, err
	}
	if err := st.migrate(ctx); err != nil {
		st.close()
		return nil, err
	}
	return &Service{
		cfg:   cfg,
		now:   opts.Clock,
		log:   opts.Logger,
		store: st,
		after: opts.After,
		fetchers: map[string]fetcher{
			UpstreamClaude:     &meridianClient{baseURL: cfg.MeridianURL, apiKey: cfg.MeridianAPIKey, http: opts.HTTPClient},
			UpstreamOpenCodeGo: &openCodeGoClient{baseURL: cfg.OpenCodeGoURL, apiKey: cfg.OpenCodeGoAPIKey, http: opts.HTTPClient},
		},
		lastError: map[string]string{},
		loc:       opts.Location,
	}, nil
}

// Close releases the database pool.
func (s *Service) Close() { s.store.close() }

// fetcher reads one Upstream's current Quota as one sample per window.
type fetcher interface {
	fetch(ctx context.Context, now time.Time) ([]Sample, error)
}

// Run polls every Upstream independently, each immediately and then every
// its own interval, until ctx is done.
func (s *Service) Run(ctx context.Context) {
	var wg sync.WaitGroup
	for name := range s.fetchers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			s.runUpstream(ctx, name)
		}()
	}
	wg.Wait()
}

func (s *Service) runUpstream(ctx context.Context, upstream string) {
	interval := s.cfg.interval(upstream)
	for {
		s.poll(ctx, upstream)
		select {
		case <-ctx.Done():
			return
		case <-s.after(interval):
		}
	}
}

func (s *Service) poll(ctx context.Context, upstream string) {
	samples, err := s.fetchers[upstream].fetch(ctx, s.now())
	if err == nil {
		err = s.store.insert(ctx, samples)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err != nil {
		if ctx.Err() != nil {
			return
		}
		s.log.Error("quota poll failed", "upstream", upstream, "error", err)
		s.lastError[upstream] = err.Error()
		return
	}
	s.log.Info("quota polled", "upstream", upstream, "windows", len(samples))
	delete(s.lastError, upstream)
}

// Handler serves the HTTP API.
func (s *Service) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/quota", s.handleQuota)
	mux.HandleFunc("GET /healthz", s.handleHealthz)
	return mux
}

type windowView struct {
	Utilization float64    `json:"utilization"`
	ResetsAt    *time.Time `json:"resets_at"`
	FetchedAt   time.Time  `json:"fetched_at"`
	Stale       bool       `json:"stale"`

	ProjectedExhaustion *time.Time `json:"projected_exhaustion"`
	Verdict             *string    `json:"verdict"`
	Confidence          *string    `json:"confidence"`
	// Seeded is true while the imported CPA seed still weighs in the profile.
	Seeded bool `json:"seeded,omitempty"`
}

type upstreamView struct {
	LastError *string               `json:"last_error"`
	Windows   map[string]windowView `json:"windows"`
}

type quotaResponse struct {
	Upstreams map[string]upstreamView `json:"upstreams"`
}

func (s *Service) handleQuota(w http.ResponseWriter, r *http.Request) {
	samples, err := s.store.latest(r.Context())
	if err != nil {
		s.log.Error("read samples", "error", err)
		http.Error(w, "database unavailable", http.StatusServiceUnavailable)
		return
	}
	now := s.now()

	resp := quotaResponse{Upstreams: map[string]upstreamView{}}
	for name := range s.fetchers {
		resp.Upstreams[name] = upstreamView{Windows: map[string]windowView{}}
	}
	for _, smp := range samples {
		up, ok := resp.Upstreams[smp.Upstream]
		if !ok {
			up = upstreamView{Windows: map[string]windowView{}}
			resp.Upstreams[smp.Upstream] = up
		}
		up.Windows[smp.Window] = windowView{
			Utilization: smp.Utilization,
			ResetsAt:    smp.ResetsAt,
			FetchedAt:   smp.ObservedAt,
			Stale:       now.Sub(smp.ObservedAt) > 3*s.cfg.interval(smp.Upstream),
		}
	}
	if err := s.attachProjections(r.Context(), &resp, now); err != nil {
		s.log.Error("project quota; serving without projections", "error", err)
	}
	s.mu.Lock()
	for name, up := range resp.Upstreams {
		if msg, ok := s.lastError[name]; ok {
			up.LastError = &msg
			resp.Upstreams[name] = up
		}
	}
	s.mu.Unlock()

	writeJSON(w, http.StatusOK, resp)
}

func (s *Service) handleHealthz(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	if err := s.store.ping(ctx); err != nil {
		s.log.Error("healthz: database unreachable", "error", err)
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"status": "unavailable"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
