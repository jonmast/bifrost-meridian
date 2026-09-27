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
	Clock      Clock
	Timer      Timer // fires relative to Clock; defaults to real time
	HTTPClient *http.Client
	Logger     *slog.Logger
}

// Service is the Quota Service: poller plus HTTP API over one store.
type Service struct {
	cfg       Config
	now       Clock
	timer     Timer
	log       *slog.Logger
	store     *store
	meridian  *meridianClient
	upstreams []*upstream

	mu        sync.Mutex
	lastError map[string]string
}

// New connects to Postgres and applies migrations.
func New(ctx context.Context, cfg Config, opts Options) (*Service, error) {
	if opts.Clock == nil {
		opts.Clock = time.Now
	}
	if opts.HTTPClient == nil {
		opts.HTTPClient = &http.Client{Timeout: 30 * time.Second}
	}
	if opts.Logger == nil {
		opts.Logger = slog.Default()
	}
	st, err := openStore(ctx, cfg.DatabaseURL)
	if err != nil {
		return nil, err
	}
	if err := st.migrate(ctx); err != nil {
		st.close()
		return nil, err
	}
	if opts.Timer == nil {
		clock := opts.Clock
		opts.Timer = func(at time.Time) <-chan time.Time { return time.After(at.Sub(clock())) }
	}
	s := &Service{
		cfg:       cfg,
		now:       opts.Clock,
		timer:     opts.Timer,
		log:       opts.Logger,
		store:     st,
		meridian:  &meridianClient{baseURL: cfg.MeridianURL, apiKey: cfg.MeridianAPIKey, http: opts.HTTPClient},
		lastError: map[string]string{},
	}
	s.upstreams = []*upstream{newUpstream(UpstreamClaude, s.meridian.fetch)}
	return s, nil
}

// Close releases the database pool.
func (s *Service) Close() { s.store.close() }

// Run polls each Upstream immediately, then every PollInterval (backing off
// on failure), and prunes old samples daily, until ctx is done.
func (s *Service) Run(ctx context.Context) {
	var wg sync.WaitGroup
	for _, u := range s.upstreams {
		wg.Go(func() { s.schedule(ctx, u) })
	}
	wg.Go(func() { s.pruneDaily(ctx) })
	wg.Wait()
}

// Handler serves the HTTP API.
func (s *Service) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/quota", s.handleQuota)
	mux.HandleFunc("POST /v1/quota/refresh", s.handleRefresh)
	mux.HandleFunc("GET /v1/quota/history", s.handleHistory)
	mux.HandleFunc("GET /healthz", s.handleHealthz)
	return mux
}

type windowView struct {
	Utilization float64    `json:"utilization"`
	ResetsAt    *time.Time `json:"resets_at"`
	FetchedAt   time.Time  `json:"fetched_at"`
	Stale       bool       `json:"stale"`
}

type upstreamView struct {
	LastError *string               `json:"last_error"`
	Windows   map[string]windowView `json:"windows"`
}

type quotaResponse struct {
	Upstreams map[string]upstreamView `json:"upstreams"`
}

func (s *Service) handleQuota(w http.ResponseWriter, r *http.Request) {
	resp, err := s.buildQuota(r.Context())
	if err != nil {
		s.log.Error("read samples", "error", err)
		http.Error(w, "database unavailable", http.StatusServiceUnavailable)
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

// buildQuota assembles the GET /v1/quota body.
func (s *Service) buildQuota(ctx context.Context) (quotaResponse, error) {
	samples, err := s.store.latest(ctx)
	if err != nil {
		return quotaResponse{}, err
	}
	now := s.now()
	staleAfter := 3 * s.cfg.PollInterval

	resp := quotaResponse{Upstreams: map[string]upstreamView{
		UpstreamClaude: {Windows: map[string]windowView{}},
	}}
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
			Stale:       now.Sub(smp.ObservedAt) > staleAfter,
		}
	}
	s.mu.Lock()
	for name, up := range resp.Upstreams {
		if msg, ok := s.lastError[name]; ok {
			up.LastError = &msg
			resp.Upstreams[name] = up
		}
	}
	s.mu.Unlock()
	return resp, nil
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
