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
}

// ConfigFromEnv reads Config from the environment, applying defaults.
func ConfigFromEnv() (Config, error) {
	cfg := Config{
		ListenAddr:     getenv("LISTEN_ADDR", ":8080"),
		DatabaseURL:    os.Getenv("DATABASE_URL"),
		MeridianURL:    getenv("MERIDIAN_URL", "http://meridian:3456"),
		MeridianAPIKey: os.Getenv("MERIDIAN_API_KEY"),
		PollInterval:   5 * time.Minute,
	}
	if v := os.Getenv("POLL_INTERVAL"); v != "" {
		d, err := time.ParseDuration(v)
		if err != nil || d <= 0 {
			return Config{}, fmt.Errorf("POLL_INTERVAL: invalid duration %q", v)
		}
		cfg.PollInterval = d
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
