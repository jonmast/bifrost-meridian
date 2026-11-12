package quota_test

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jonmast/bifrost-meridian/quota-service/internal/quota"
)

const (
	usagePath   = "/api/oauth/usage"
	tokenPath   = "/v1/oauth/token"
	profilePath = "/api/oauth/profile"
	publicURL   = "https://sextant.example"
)

// testLogin is a Claude Login to store before the first poll.
type testLogin struct {
	access, refresh  string
	expires          time.Time
	refreshExpiresAt *time.Time
}

// longLivedLogin's access token outlives every test, so it is never renewed.
var longLivedLogin = testLogin{access: "test-access-token", refresh: "test-refresh-token", expires: time.Date(2100, 1, 1, 0, 0, 0, 0, time.UTC)}

// seedLogin stores l as the Claude Login, replacing any.
func seedLogin(t *testing.T, dsn string, l testLogin) {
	t.Helper()
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	if _, err := conn.Exec(ctx, `INSERT INTO claude_login (access_token, refresh_token, expires_at, refresh_expires_at, signed_in_at)
		VALUES ($1, $2, $3, $4, now())
		ON CONFLICT (id) DO UPDATE SET access_token = excluded.access_token, refresh_token = excluded.refresh_token,
			expires_at = excluded.expires_at, refresh_expires_at = excluded.refresh_expires_at`,
		l.access, l.refresh, l.expires, l.refreshExpiresAt); err != nil {
		t.Fatal(err)
	}
}

func storedRefreshToken(t *testing.T, dsn string) string {
	t.Helper()
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	var token string
	if err := conn.QueryRow(ctx, `SELECT refresh_token FROM claude_login`).Scan(&token); err != nil {
		t.Fatal(err)
	}
	return token
}

func ptr[T any](v T) *T { return &v }

// win is one usage window: utilization in percent and its reset.
type win struct {
	util  float64
	reset *time.Time
}

// usageJSON is an Anthropic /api/oauth/usage body. A nil 5h or 7d window is
// null; a nil fable leaves out the Fable weekly limit, which sits beside a
// per-model limit Sextant ignores.
func usageJSON(fiveHour, sevenDay, fable *win) string {
	window := func(w *win) any {
		if w == nil {
			return nil
		}
		return map[string]any{"utilization": w.util, "resets_at": w.reset}
	}
	limits := []any{map[string]any{"kind": "weekly_scoped", "percent": 90, "resets_at": nil,
		"scope": map[string]any{"model": map[string]any{"id": nil, "display_name": "Opus"}}}}
	if fable != nil {
		limits = append(limits, map[string]any{"kind": "weekly_scoped", "percent": fable.util, "resets_at": fable.reset,
			"scope": map[string]any{"model": map[string]any{"id": nil, "display_name": "Fable"}}})
	}
	b, _ := json.Marshal(map[string]any{"five_hour": window(fiveHour), "seven_day": window(sevenDay),
		"seven_day_opus": nil, "limits": limits})
	return string(b)
}

// fakeAnthropic serves the usage, profile and OAuth token endpoints. It
// accepts only its current access token, and only its current refresh token,
// which it rotates on every renewal, as Anthropic does.
type fakeAnthropic struct {
	mu          sync.Mutex
	access      string
	refresh     string
	issued      int
	usageHits   int
	tokenHits   int
	failRenew   bool
	lastGrant   map[string]string
	refreshLife int64 // seconds; 0 leaves refresh_token_expires_in out
	// gate, if set, holds token requests until it is closed.
	gate chan struct{}
}

func (f *fakeAnthropic) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == tokenPath {
		f.mu.Lock()
		f.tokenHits++
		gate := f.gate
		f.mu.Unlock()
		if gate != nil {
			<-gate
		}
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	switch r.URL.Path {
	case usagePath, profilePath:
		if r.Header.Get("Authorization") != "Bearer "+f.access || r.Header.Get("anthropic-beta") != "oauth-2025-04-20" {
			http.Error(w, `{"type":"error","error":{"type":"authentication_error"}}`, http.StatusUnauthorized)
			return
		}
		if r.URL.Path == profilePath {
			fmt.Fprint(w, `{"account":{"email":"max@example.com"}}`)
			return
		}
		f.usageHits++
		fmt.Fprint(w, usageJSON(&win{12, nil}, &win{34, nil}, nil))
	case tokenPath:
		var grant map[string]string
		_ = json.NewDecoder(r.Body).Decode(&grant)
		f.lastGrant = grant
		if grant["client_id"] != "9d1c250a-e61b-44d9-88ed-5944d1962f5e" {
			http.Error(w, `{"error":"invalid_client"}`, http.StatusBadRequest)
			return
		}
		switch grant["grant_type"] {
		case "refresh_token":
			if f.failRenew || grant["refresh_token"] != f.refresh {
				http.Error(w, `{"error":"invalid_grant"}`, http.StatusBadRequest)
				return
			}
		case "authorization_code":
			if grant["code"] != "good-code" {
				http.Error(w, `{"error":"invalid_grant"}`, http.StatusBadRequest)
				return
			}
		default:
			http.Error(w, `{"error":"unsupported_grant_type"}`, http.StatusBadRequest)
			return
		}
		f.issued++
		f.access, f.refresh = fmt.Sprintf("access-%d", f.issued), fmt.Sprintf("refresh-%d", f.issued)
		resp := map[string]any{"access_token": f.access, "refresh_token": f.refresh, "expires_in": 28800}
		if f.refreshLife > 0 {
			resp["refresh_token_expires_in"] = f.refreshLife
		}
		_ = json.NewEncoder(w).Encode(resp)
	default:
		http.NotFound(w, r)
	}
}

func (f *fakeAnthropic) counts() (usage, token int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.usageHits, f.tokenHits
}

// startClaude runs the service against f with login stored (none if nil).
func startClaude(t *testing.T, f *fakeAnthropic, login *testLogin) (*harness, string) {
	t.Helper()
	dsn, _ := newDatabase(t)
	h := startWith(t, dsn, f, func(c *quota.Config) { c.PublicURL = publicURL }, func(dsn string) {
		if login != nil {
			seedLogin(t, dsn, *login)
		}
	})
	return h, dsn
}

var t1 = time.Date(2026, 9, 1, 12, 0, 0, 0, time.UTC) // start's clock

func TestNoLoginFailsWithSignInHint(t *testing.T) {
	f := &fakeAnthropic{}
	h, _ := startClaude(t, f, nil)

	claude := h.eventually(t, func(u upstream) bool { return u.LastError != nil })
	assertLastErrorMentions(t, claude, "no Claude Login; sign in at "+publicURL+"/claude/login")
	if usage, token := f.counts(); usage != 0 || token != 0 {
		t.Errorf("Anthropic hits = usage %d, token %d; want none without a Login", usage, token)
	}
}

func TestRenewsNearExpiryAndStoresRotatedToken(t *testing.T) {
	f := &fakeAnthropic{access: "old-access", refresh: "old-refresh"}
	h, dsn := startClaude(t, f, &testLogin{access: "old-access", refresh: "old-refresh", expires: t1.Add(5 * time.Minute)})

	claude := h.eventually(t, hasWindows)
	if claude.LastError != nil || claude.Windows["5h"].Utilization != 12 || claude.Windows["7d"].Utilization != 34 {
		t.Fatalf("claude = %+v, want 5h 12 and 7d 34", claude)
	}
	if got := f.lastGrant["grant_type"]; got != "refresh_token" {
		t.Errorf("grant_type = %q, want refresh_token", got)
	}
	if got := storedRefreshToken(t, dsn); got != "refresh-1" {
		t.Errorf("stored refresh token = %q, want the rotated refresh-1", got)
	}

	// The renewed token lasts 8h: the next poll uses it without renewing.
	h.clock.Advance(time.Minute)
	resp, err := http.Post(h.api.URL+"/v1/quota/refresh", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if usage, token := f.counts(); usage != 2 || token != 1 {
		t.Errorf("Anthropic hits = usage %d, token %d; want 2 and 1", usage, token)
	}
}

func TestRejectedTokenIsRenewedOnceAndRetried(t *testing.T) {
	f := &fakeAnthropic{access: "current-access", refresh: "old-refresh"}
	h, _ := startClaude(t, f, &testLogin{access: "revoked-access", refresh: "old-refresh", expires: t1.Add(time.Hour)})

	claude := h.eventually(t, hasWindows)
	if claude.LastError != nil {
		t.Fatalf("last_error = %q, want null", *claude.LastError)
	}
	if usage, token := f.counts(); usage != 1 || token != 1 {
		t.Errorf("Anthropic hits = usage %d, token %d; want 1 and 1", usage, token)
	}
}

func TestFailedRenewalNamesSignIn(t *testing.T) {
	f := &fakeAnthropic{access: "old-access", refresh: "old-refresh", failRenew: true}
	h, _ := startClaude(t, f, &testLogin{access: "old-access", refresh: "old-refresh", expires: t1.Add(time.Minute)})

	claude := h.eventually(t, func(u upstream) bool { return u.LastError != nil })
	assertLastErrorMentions(t, claude, "invalid_grant")
	assertLastErrorMentions(t, claude, "sign in at "+publicURL+"/claude/login")
	if len(claude.Windows) != 0 {
		t.Errorf("windows = %+v, want none", claude.Windows)
	}
}

func TestOverlappingInstancesRenewOnce(t *testing.T) {
	gate := make(chan struct{})
	release := sync.OnceFunc(func() { close(gate) })
	t.Cleanup(release)
	f := &fakeAnthropic{access: "old-access", refresh: "old-refresh", gate: gate}
	dsn, _ := newDatabase(t)
	first := startWith(t, dsn, f, nil, func(dsn string) {
		seedLogin(t, dsn, testLogin{access: "old-access", refresh: "old-refresh", expires: t1.Add(time.Minute)})
	})
	waitFor(t, "first renewal to reach Anthropic", func() bool { _, token := f.counts(); return token == 1 })

	// The second instance polls while the first is still renewing: it must
	// wait for the renewed token rather than spend the old refresh token.
	second := startWith(t, dsn, f, nil, nil)
	time.Sleep(200 * time.Millisecond)
	release()
	for _, h := range []*harness{first, second} {
		if claude := h.eventually(t, hasWindows); claude.LastError != nil {
			t.Errorf("last_error = %q, want null", *claude.LastError)
		}
	}
	waitFor(t, "both instances to poll", func() bool { usage, _ := f.counts(); return usage == 2 })
	if _, token := f.counts(); token != 1 {
		t.Errorf("token endpoint hits = %d, want one renewal across both instances", token)
	}
}

type quotaWarning struct {
	Warning        *string    `json:"warning"`
	LoginExpiresAt *time.Time `json:"login_expires_at"`
}

func (h *harness) claudeWarning(t *testing.T) quotaWarning {
	t.Helper()
	resp, err := http.Get(h.api.URL + "/v1/quota")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var body struct {
		Upstreams map[string]quotaWarning `json:"upstreams"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	return body.Upstreams["claude"]
}

func TestWarnsBeforeTheLoginExpires(t *testing.T) {
	expires := t1.Add(4 * 24 * time.Hour)
	f := &fakeAnthropic{access: "a", refresh: "r"}
	h, dsn := startClaude(t, f, &testLogin{access: "a", refresh: "r", expires: t1.Add(time.Hour), refreshExpiresAt: &expires})
	h.eventually(t, hasWindows)

	got := h.claudeWarning(t)
	if got.Warning != nil {
		t.Errorf("warning 4 days out = %q, want none", *got.Warning)
	}
	if got.LoginExpiresAt == nil || !got.LoginExpiresAt.Equal(expires) {
		t.Errorf("login_expires_at = %v, want %v", got.LoginExpiresAt, expires)
	}

	h.clock.Advance(25 * time.Hour) // 71h left
	got = h.claudeWarning(t)
	want := "Claude Login expires " + expires.In(time.Local).Format("Mon Jan 2 15:04 MST") + "; sign in at " + publicURL + "/claude/login"
	if got.Warning == nil || *got.Warning != want {
		t.Errorf("warning = %v, want %q", got.Warning, want)
	}

	h.clock.Advance(71 * time.Hour)
	if got = h.claudeWarning(t); got.Warning == nil || !strings.HasPrefix(*got.Warning, "Claude Login expired ") {
		t.Errorf("warning past expiry = %v, want it to say the Login expired", got.Warning)
	}

	// Signing in again with a later expiry clears it.
	later := expires.Add(30 * 24 * time.Hour)
	seedLogin(t, dsn, testLogin{access: "a", refresh: "r", expires: t1.Add(time.Hour), refreshExpiresAt: &later})
	if got = h.claudeWarning(t); got.Warning != nil {
		t.Errorf("warning after a new Login = %q, want none", *got.Warning)
	}
}

func postJSON(t *testing.T, h *harness, path string, body any, header http.Header) (int, map[string]any) {
	t.Helper()
	raw, _ := json.Marshal(body)
	req, _ := http.NewRequest(http.MethodPost, h.api.URL+path, strings.NewReader(string(raw)))
	req.Header.Set("Content-Type", "application/json")
	for k, v := range header {
		req.Header[k] = v
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var out map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&out)
	return resp.StatusCode, out
}

func TestSignInStoresLoginAndPolls(t *testing.T) {
	f := &fakeAnthropic{refreshLife: 30 * 24 * 3600}
	h, dsn := startClaude(t, f, nil)
	h.eventually(t, func(u upstream) bool { return u.LastError != nil })

	resp, err := http.Get(h.api.URL + "/claude/login")
	if err != nil {
		t.Fatal(err)
	}
	page, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(page), "Claude Login") || resp.Header.Get("Content-Security-Policy") == "" {
		t.Fatalf("GET /claude/login: %d, CSP %q", resp.StatusCode, resp.Header.Get("Content-Security-Policy"))
	}

	code, started := postJSON(t, h, "/claude/login/start", map[string]any{}, nil)
	if code != http.StatusOK {
		t.Fatalf("start: %d %v", code, started)
	}
	authorize, err := url.Parse(started["authorize_url"].(string))
	if err != nil {
		t.Fatal(err)
	}
	q := authorize.Query()
	if authorize.Host != "claude.com" || q.Get("client_id") != "9d1c250a-e61b-44d9-88ed-5944d1962f5e" ||
		q.Get("redirect_uri") != "https://platform.claude.com/oauth/code/callback" || q.Get("code_challenge_method") != "S256" ||
		!strings.Contains(q.Get("scope"), "user:profile") || q.Get("state") == "" || q.Get("code_challenge") == "" {
		t.Fatalf("authorize URL = %s", authorize)
	}

	code, status := postJSON(t, h, "/claude/login/finish", map[string]string{"code": "good-code#" + q.Get("state")}, nil)
	if code != http.StatusOK {
		t.Fatalf("finish: %d %v", code, status)
	}
	verifier := sha256.Sum256([]byte(f.lastGrant["code_verifier"]))
	if f.lastGrant["grant_type"] != "authorization_code" || base64.RawURLEncoding.EncodeToString(verifier[:]) != q.Get("code_challenge") ||
		f.lastGrant["state"] != q.Get("state") {
		t.Errorf("code exchange = %v, want the authorization_code grant with the PKCE verifier", f.lastGrant)
	}
	if status["signed_in"] != true || status["account"] != "max@example.com" || status["last_error"] != nil {
		t.Errorf("status = %v, want signed in as max@example.com with a clean poll", status)
	}
	if got, _ := time.Parse(time.RFC3339, fmt.Sprint(status["expires_at"])); !got.Equal(t1.Add(30 * 24 * time.Hour)) {
		t.Errorf("expires_at = %v, want %s", status["expires_at"], t1.Add(30*24*time.Hour))
	}
	for _, field := range []string{"access_token", "refresh_token"} {
		if _, ok := status[field]; ok {
			t.Errorf("status carries %s", field)
		}
	}
	if got := storedRefreshToken(t, dsn); got != "refresh-1" {
		t.Errorf("stored refresh token = %q, want refresh-1", got)
	}
	if claude := h.quota(t)["claude"]; claude.LastError != nil || !hasWindows(claude) {
		t.Errorf("claude after sign-in = %+v, want polled", claude)
	}

	// A code is good for one finish only.
	if code, _ := postJSON(t, h, "/claude/login/finish", map[string]string{"code": "good-code#" + q.Get("state")}, nil); code != http.StatusBadRequest {
		t.Errorf("reused state: %d, want 400", code)
	}
}

func TestSignInRejectsCrossSiteRequests(t *testing.T) {
	h, _ := startClaude(t, &fakeAnthropic{}, nil)

	resp, err := http.Post(h.api.URL+"/claude/login/start", "application/x-www-form-urlencoded", strings.NewReader(""))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Errorf("form post: %d, want 403", resp.StatusCode)
	}
	if code, _ := postJSON(t, h, "/claude/login/start", map[string]any{}, http.Header{"Origin": {"https://evil.example"}}); code != http.StatusForbidden {
		t.Errorf("foreign Origin: %d, want 403", code)
	}
	if code, _ := postJSON(t, h, "/claude/login/finish", map[string]string{"code": "good-code#unknown"}, nil); code != http.StatusBadRequest {
		t.Errorf("unknown state: %d, want 400", code)
	}
}
