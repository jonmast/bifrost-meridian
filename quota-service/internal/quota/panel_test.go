package quota_test

import (
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/jonmast/bifrost-meridian/quota-service/internal/quota"
)

func getPanel(t *testing.T, url string) (*http.Response, string) {
	t.Helper()
	resp, err := http.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	return resp, string(raw)
}

func TestPanelIsSelfContainedAndHardened(t *testing.T) {
	h := startHub(t, &fakeGateway{})

	resp, doc := getPanel(t, h.api.URL+"/")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /: %d %s", resp.StatusCode, doc)
	}
	for name, want := range map[string]string{
		"Content-Type":           "text/html; charset=utf-8",
		"Cache-Control":          "no-store",
		"X-Content-Type-Options": "nosniff",
		"Referrer-Policy":        "no-referrer",
	} {
		if got := resp.Header.Get(name); got != want {
			t.Errorf("%s = %q, want %q", name, got, want)
		}
	}
	csp := resp.Header.Get("Content-Security-Policy")
	for _, directive := range []string{"default-src 'none'", "connect-src 'self'", "frame-ancestors 'none'", "object-src 'none'"} {
		if !strings.Contains(csp, directive) {
			t.Errorf("CSP missing %q: %s", directive, csp)
		}
	}

	// The panel reads the same JSON as any other client, and carries both
	// views, the classification colours and the three-state countdown.
	for _, want := range []string{
		`LIST_ROUTE="/v1/sessions"`, "sessions-view", "detail-view", ".bar.miss", ".bar.neutral",
		"context_tokens", "cache_read_tokens", "cache_write_tokens", "cache_write_5m_tokens", "cache_write_1h_tokens",
		"cache_expiry", "ttl_source", "expires_at", `source!=="write"&&source!=="inherited"`,
		".expiry.warm{", ".expiry.cold{", ".expiry.unknown{", ".expiry.none{",
		`label:"expired"`, `label:"unknown"`, `label:"no cache"`, "setInterval(tick,1000)",
		"last_error", "children", "parent_session_id",
		"req.meridian", "cache_miss_alert", "cache_miss_alerts", ".bar.alerted::after", "cache_hit_rate",
		`href="/claude/login"`, `request("/claude/login/status")`, "login.warning",
	} {
		if !strings.Contains(doc, want) {
			t.Errorf("panel missing %q", want)
		}
	}
	// No external assets, no dynamic code, no unsafe DOM sinks, no stored
	// credentials. Without a dashboard URL there are no log links either.
	for _, forbidden := range []string{
		"<script src=", "<link ", "@import", "eval(", "new Function", ".innerHTML",
		"localStorage", "sessionStorage", "indexedDB", "Authorization", "http://", "https://",
	} {
		if strings.Contains(doc, forbidden) {
			t.Errorf("panel contains forbidden %q", forbidden)
		}
	}
	if !strings.Contains(doc, `BIFROST_LOGS="";`) {
		t.Error("panel should have no Bifrost log link without BifrostDashboardURL")
	}

	for _, path := range []string{"/nope", "/v1/nope"} {
		if resp, _ := getPanel(t, h.api.URL+path); resp.StatusCode != http.StatusNotFound {
			t.Errorf("GET %s: %d, want 404", path, resp.StatusCode)
		}
	}
	if resp, err := http.Post(h.api.URL+"/", "text/plain", nil); err != nil {
		t.Fatal(err)
	} else if resp.Body.Close(); resp.StatusCode != http.StatusMethodNotAllowed {
		t.Errorf("POST /: %d, want 405", resp.StatusCode)
	}
}

func TestPanelLinksRequestsToTheirGatewayLog(t *testing.T) {
	h := startHub(t, &fakeGateway{}, func(cfg *quota.Config) {
		cfg.BifrostDashboardURL = "https://bifrost.example/</script>/"
	})
	_, doc := getPanel(t, h.api.URL+"/")
	// The URL is JSON-escaped, so it can't end the script element.
	if want := `BIFROST_LOGS="https://bifrost.example/\u003c/script\u003e/workspace/logs?selected_log=";`; !strings.Contains(doc, want) {
		t.Errorf("panel missing %s", want)
	}
	if strings.Count(doc, "</script>") != 1 {
		t.Error("dashboard URL closed the script element")
	}
}

func TestDashboardURLMustBeAbsolute(t *testing.T) {
	t.Setenv("DATABASE_URL", "postgres://x")
	for _, v := range []string{"bifrost.example", "/workspace", "javascript:alert(1)"} {
		t.Setenv("BIFROST_DASHBOARD_URL", v)
		if _, err := quota.ConfigFromEnv(); err == nil {
			t.Errorf("BIFROST_DASHBOARD_URL=%q accepted", v)
		}
	}
	t.Setenv("BIFROST_DASHBOARD_URL", "https://bifrost.example")
	if cfg, err := quota.ConfigFromEnv(); err != nil || cfg.BifrostDashboardURL != "https://bifrost.example" {
		t.Errorf("ConfigFromEnv = %+v, %v", cfg.BifrostDashboardURL, err)
	}
}
