// Package quota is Sextant, the Telemetry Hub: it polls Quota from each
// Upstream, request logs from the Gateway and per-request telemetry from
// Meridian, stores them in Postgres and serves them over HTTP.
package quota

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"slices"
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
	// Location sets the day type and hour for projection profiles and where
	// the usage summary's default day starts; nil means time.Local (TZ).
	Location *time.Location
}

// Service is Sextant: pollers plus HTTP API over one store.
type Service struct {
	cfg   Config
	now   Clock
	log   *slog.Logger
	store *store
	after func(time.Duration) <-chan time.Time
	// quota are the Upstreams' Quota sources, which /v1/quota reports;
	// telemetry are the rest, which /v1/sessions reports; sources are both.
	quota     []*source
	telemetry []*source
	sources   []*source
	loc       *time.Location
	panel     []byte
	// claudeLogin is the Claude Login the claude Upstream is read with.
	claudeLogin *claudeLogin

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
	s := &Service{
		cfg:       cfg,
		now:       opts.Clock,
		log:       opts.Logger,
		store:     st,
		after:     opts.After,
		lastError: map[string]string{},
		loc:       opts.Location,
		panel:     renderPanel(cfg.BifrostDashboardURL),
	}
	s.claudeLogin = &claudeLogin{store: st, tokenURL: cfg.ClaudeTokenURL, apiURL: cfg.ClaudeAPIURL, publicURL: cfg.PublicURL, http: opts.HTTPClient}
	claude := &claudeClient{apiURL: cfg.ClaudeAPIURL, login: s.claudeLogin, http: opts.HTTPClient}
	openCodeGo := &openCodeGoClient{baseURL: cfg.OpenCodeGoURL, apiKey: cfg.OpenCodeGoAPIKey, http: opts.HTTPClient}
	s.quota = []*source{
		newSource(UpstreamClaude, s.pollQuota(claude.fetch)),
		newSource(UpstreamOpenCodeGo, s.pollQuota(openCodeGo.fetch)),
	}
	// No token means no Copilot seat is wired up; leave the Upstream out
	// rather than reporting a poll that can never succeed.
	if cfg.CopilotToken != "" {
		copilot := &copilotClient{baseURL: cfg.CopilotURL, token: cfg.CopilotToken, http: opts.HTTPClient}
		s.quota = append(s.quota, newSource(UpstreamCopilot, s.pollQuota(copilot.fetch)))
	}
	telemetry := &meridianTelemetryClient{baseURL: cfg.MeridianURL, apiKey: cfg.MeridianAPIKey, http: opts.HTTPClient}
	s.telemetry = append(s.telemetry, newSource(SourceMeridian, s.pollMeridian(telemetry)))
	if cfg.BifrostURL != "" {
		gateway := &gatewayClient{baseURL: cfg.BifrostURL, setupToken: cfg.BifrostSetupToken, http: opts.HTTPClient}
		s.telemetry = append(s.telemetry, newSource(SourceBifrost, s.pollGateway(gateway)))
	}
	s.sources = slices.Concat(s.quota, s.telemetry)
	return s, nil
}

// Close releases the database pool.
func (s *Service) Close() { s.store.close() }

// Run polls each source immediately, then every its own interval (backing
// off on failure), and prunes old samples daily, until ctx is done.
func (s *Service) Run(ctx context.Context) {
	var wg sync.WaitGroup
	for _, src := range s.sources {
		wg.Go(func() { s.schedule(ctx, src) })
	}
	wg.Go(func() { s.pruneDaily(ctx) })
	wg.Wait()
}

// Handler serves the HTTP API.
func (s *Service) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", s.handlePanel)
	mux.HandleFunc("GET /v1/quota", s.handleQuota)
	mux.HandleFunc("POST /v1/quota/refresh", s.handleRefresh)
	mux.HandleFunc("GET /v1/quota/history", s.handleHistory)
	mux.HandleFunc("GET /v1/sessions", s.handleSessions)
	mux.HandleFunc("GET /v1/sessions/{id}", s.handleSession)
	mux.HandleFunc("GET /v1/cache/{id}", s.handleSessionCache)
	mux.HandleFunc("GET /v1/usage/summary", s.handleUsageSummary)
	mux.HandleFunc("GET "+claudeLoginPage, s.handleLoginPage)
	mux.HandleFunc("GET "+claudeLoginPage+"/status", s.handleLoginStatus)
	mux.HandleFunc("POST "+claudeLoginPage+"/start", s.handleLoginStart)
	mux.HandleFunc("POST "+claudeLoginPage+"/finish", s.handleLoginFinish)
	mux.HandleFunc("GET /healthz", s.handleHealthz)
	return mux
}

type windowView struct {
	Utilization float64    `json:"utilization"`
	ResetsAt    *time.Time `json:"resets_at"`
	FetchedAt   time.Time  `json:"fetched_at"`
	Stale       bool       `json:"stale"`

	ProjectedExhaustion   *time.Time `json:"projected_exhaustion"`
	Verdict               *string    `json:"verdict"`
	Confidence            *string    `json:"confidence"`
	ElapsedFraction       *float64   `json:"elapsed_fraction"`
	ExpectedFraction      *float64   `json:"expected_fraction"`
	ProjectedUsedPercent  *float64   `json:"projected_used_percent"`
	NaiveProjectedPercent *float64   `json:"naive_projected_percent"`
	Basis                 *string    `json:"basis"`
	WindowSeconds         *int64     `json:"window_seconds"`
	// Seeded is true while the imported CPA seed still weighs in the profile.
	Seeded bool `json:"seeded,omitempty"`
}

type upstreamView struct {
	LastError *string               `json:"last_error"`
	Windows   map[string]windowView `json:"windows"`
	// Warning is something to act on before it breaks polling, such as the
	// Claude Login nearing its expiry. LoginExpiresAt is that expiry.
	Warning        *string    `json:"warning,omitempty"`
	LoginExpiresAt *time.Time `json:"login_expires_at,omitempty"`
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

	resp := quotaResponse{Upstreams: map[string]upstreamView{}}
	for _, src := range s.quota {
		resp.Upstreams[src.name] = upstreamView{Windows: map[string]windowView{}}
	}
	// A window an upstream stops reporting (Claude Ultra has no 5h) keeps its
	// last sample forever. While the upstream still answers for its other
	// windows, that sample is a leftover, not a reading, so it is left out.
	// When every window is stale the upstream itself is down and they all stay.
	polling := map[string]bool{}
	for _, smp := range samples {
		if !s.sampleStale(smp, now) {
			polling[smp.Upstream] = true
		}
	}
	for _, smp := range samples {
		if polling[smp.Upstream] && s.sampleStale(smp, now) {
			continue
		}
		up, ok := resp.Upstreams[smp.Upstream]
		if !ok {
			up = upstreamView{Windows: map[string]windowView{}}
			resp.Upstreams[smp.Upstream] = up
		}
		up.Windows[smp.Window] = windowView{
			Utilization: smp.Utilization,
			ResetsAt:    smp.ResetsAt,
			FetchedAt:   smp.ObservedAt,
			Stale:       s.sampleStale(smp, now),
		}
	}
	if err := s.attachProjections(ctx, &resp, now); err != nil {
		s.log.Error("project quota; serving without projections", "error", err)
	}
	login, err := s.store.claudeLogin(ctx)
	if err != nil {
		return quotaResponse{}, err
	}
	if up, ok := resp.Upstreams[UpstreamClaude]; ok && login != nil {
		up.Warning = s.loginWarning(login, now)
		up.LoginExpiresAt = login.RefreshExpiresAt
		resp.Upstreams[UpstreamClaude] = up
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

func (s *Service) sampleStale(smp Sample, now time.Time) bool {
	return now.Sub(smp.ObservedAt) > 3*s.cfg.interval(smp.Upstream)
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
