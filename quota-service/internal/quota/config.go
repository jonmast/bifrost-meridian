package quota

import (
	"errors"
	"fmt"
	"os"
	"time"
)

// Config is the Quota Service's runtime configuration, read from env.
type Config struct {
	ListenAddr     string
	DatabaseURL    string
	MeridianURL    string
	MeridianAPIKey string
	PollInterval   time.Duration

	OpenCodeGoURL    string
	OpenCodeGoAPIKey string
	// Per-Upstream poll intervals; zero means PollInterval.
	ClaudePollInterval     time.Duration
	OpenCodeGoPollInterval time.Duration
}

// interval returns the poll interval for an Upstream.
func (c Config) interval(upstream string) time.Duration {
	d := map[string]time.Duration{
		UpstreamClaude:     c.ClaudePollInterval,
		UpstreamOpenCodeGo: c.OpenCodeGoPollInterval,
	}[upstream]
	if d <= 0 {
		return c.PollInterval
	}
	return d
}

// ConfigFromEnv reads Config from the environment, applying defaults.
func ConfigFromEnv() (Config, error) {
	cfg := Config{
		ListenAddr:     getenv("LISTEN_ADDR", ":8080"),
		DatabaseURL:    os.Getenv("DATABASE_URL"),
		MeridianURL:    getenv("MERIDIAN_URL", "http://meridian:3456"),
		MeridianAPIKey: os.Getenv("MERIDIAN_API_KEY"),
		PollInterval:   5 * time.Minute,

		OpenCodeGoURL:    getenv("OPENCODE_GO_URL", "https://opencode.ai"),
		OpenCodeGoAPIKey: os.Getenv("OPENCODE_GO_API_KEY"),
	}
	for key, dst := range map[string]*time.Duration{
		"POLL_INTERVAL":             &cfg.PollInterval,
		"CLAUDE_POLL_INTERVAL":      &cfg.ClaudePollInterval,
		"OPENCODE_GO_POLL_INTERVAL": &cfg.OpenCodeGoPollInterval,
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
	return cfg, nil
}

func getenv(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}
