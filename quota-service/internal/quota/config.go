package quota

import (
	"errors"
	"fmt"
	"os"
	"time"
)

// Config is Sextant's runtime configuration, read from env.
type Config struct {
	ListenAddr     string
	DatabaseURL    string
	MeridianURL    string
	MeridianAPIKey string
	PollInterval   time.Duration

	// ClaudeAPIURL serves Anthropic's OAuth usage and profile endpoints;
	// ClaudeTokenURL is the OAuth token endpoint the Claude Login is renewed
	// and signed in at.
	ClaudeAPIURL   string
	ClaudeTokenURL string
	// ClaudeLoginWarn is how long before the Claude Login expires /v1/quota
	// starts warning; zero means three days.
	ClaudeLoginWarn time.Duration
	// PublicURL is Sextant as a browser reaches it; warnings link to its
	// Claude Login page. Empty means they name the page's path only.
	PublicURL string

	OpenCodeGoURL    string
	OpenCodeGoAPIKey string
	// CopilotURL serves GitHub's Copilot account endpoint; empty token turns
	// the copilot Upstream off.
	CopilotURL   string
	CopilotToken string
	// BifrostURL is the Gateway whose request logs are copied; empty means
	// none. BifrostSetupToken authorises its /api/* calls.
	BifrostURL        string
	BifrostSetupToken string
	// BifrostDashboardURL is Bifrost's dashboard as a browser reaches it; the
	// session cache UI links each request to its log there. Empty means no links.
	BifrostDashboardURL string

	// Per-source poll intervals; zero means PollInterval.
	ClaudePollInterval     time.Duration
	OpenCodeGoPollInterval time.Duration
	CopilotPollInterval    time.Duration
	BifrostPollInterval    time.Duration
	// MeridianTelemetryPollInterval is how often Meridian's telemetry is
	// copied. It must be short enough that Meridian's ring buffers don't
	// overflow in between.
	MeridianTelemetryPollInterval time.Duration
}

// interval returns the poll interval for a source.
func (c Config) interval(source string) time.Duration {
	d := map[string]time.Duration{
		UpstreamClaude:     c.ClaudePollInterval,
		UpstreamOpenCodeGo: c.OpenCodeGoPollInterval,
		UpstreamCopilot:    c.CopilotPollInterval,
		SourceBifrost:      c.BifrostPollInterval,
		SourceMeridian:     c.MeridianTelemetryPollInterval,
	}[source]
	if d <= 0 {
		return c.PollInterval
	}
	return d
}

func (c Config) claudeLoginWarn() time.Duration {
	if c.ClaudeLoginWarn <= 0 {
		return 72 * time.Hour
	}
	return c.ClaudeLoginWarn
}

// ConfigFromEnv reads Config from the environment, applying defaults.
func ConfigFromEnv() (Config, error) {
	cfg := Config{
		ListenAddr:     getenv("LISTEN_ADDR", ":8080"),
		DatabaseURL:    os.Getenv("DATABASE_URL"),
		MeridianURL:    getenv("MERIDIAN_URL", "http://anthropic-upstream:3456"),
		MeridianAPIKey: os.Getenv("MERIDIAN_API_KEY"),
		PollInterval:   5 * time.Minute,

		ClaudeAPIURL:    getenv("CLAUDE_API_URL", "https://api.anthropic.com"),
		ClaudeTokenURL:  getenv("CLAUDE_OAUTH_TOKEN_URL", "https://platform.claude.com/v1/oauth/token"),
		ClaudeLoginWarn: 72 * time.Hour,
		PublicURL:       os.Getenv("PUBLIC_URL"),

		OpenCodeGoURL:    getenv("OPENCODE_GO_URL", "https://opencode.ai"),
		OpenCodeGoAPIKey: os.Getenv("OPENCODE_GO_API_KEY"),

		CopilotURL:   getenv("COPILOT_URL", "https://api.github.com"),
		CopilotToken: os.Getenv("COPILOT_TOKEN"),

		BifrostURL:          os.Getenv("BIFROST_URL"),
		BifrostSetupToken:   os.Getenv("BIFROST_SETUP_TOKEN"),
		BifrostDashboardURL: os.Getenv("BIFROST_DASHBOARD_URL"),
		BifrostPollInterval: 30 * time.Second,

		MeridianTelemetryPollInterval: 30 * time.Second,
	}
	for key, dst := range map[string]*time.Duration{
		"POLL_INTERVAL":             &cfg.PollInterval,
		"CLAUDE_POLL_INTERVAL":      &cfg.ClaudePollInterval,
		"OPENCODE_GO_POLL_INTERVAL": &cfg.OpenCodeGoPollInterval,
		"COPILOT_POLL_INTERVAL":     &cfg.CopilotPollInterval,
		"BIFROST_POLL_INTERVAL":     &cfg.BifrostPollInterval,
		"CLAUDE_LOGIN_WARN":         &cfg.ClaudeLoginWarn,

		"MERIDIAN_TELEMETRY_POLL_INTERVAL": &cfg.MeridianTelemetryPollInterval,
	} {
		if v := os.Getenv(key); v != "" {
			d, err := time.ParseDuration(v)
			if err != nil || d <= 0 {
				return Config{}, fmt.Errorf("%s: invalid duration %q", key, v)
			}
			*dst = d
		}
	}
	if cfg.DatabaseURL == "" {
		return Config{}, errors.New("DATABASE_URL is required")
	}
	if cfg.BifrostDashboardURL != "" && !validDashboardURL(cfg.BifrostDashboardURL) {
		return Config{}, fmt.Errorf("BIFROST_DASHBOARD_URL: want an absolute http(s) URL, got %q", cfg.BifrostDashboardURL)
	}
	if cfg.PublicURL != "" && !validDashboardURL(cfg.PublicURL) {
		return Config{}, fmt.Errorf("PUBLIC_URL: want an absolute http(s) URL, got %q", cfg.PublicURL)
	}
	return cfg, nil
}

func getenv(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}
