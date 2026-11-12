package quota

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
)

// Claude Code's public OAuth client, as Meridian and the Claude Code CLI use
// it. The redirect URI is Anthropic's manual-code page, which shows the code
// to paste back, so Sextant needs no callback reachable from the browser.
const (
	claudeOAuthClientID    = "9d1c250a-e61b-44d9-88ed-5944d1962f5e"
	claudeOAuthAuthorize   = "https://claude.com/cai/oauth/authorize"
	claudeOAuthRedirectURI = "https://platform.claude.com/oauth/code/callback"
	claudeOAuthScopes      = "org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload"
	claudeProfilePath      = "/api/oauth/profile"

	// claudeRefreshMargin is how long before its expiry an access token is
	// renewed: more than one Claude poll interval, so a poll never sends an
	// expired one.
	claudeRefreshMargin = 10 * time.Minute
	// claudeSignInTTL is how long a started sign-in waits for its code.
	claudeSignInTTL = 15 * time.Minute
)

// claudeLoginRecord is the stored Claude Login.
type claudeLoginRecord struct {
	AccessToken  string
	RefreshToken string
	// ExpiresAt is the access token's expiry; RefreshExpiresAt is the
	// refresh token's, which renewing never moves. Past it the Login is dead.
	ExpiresAt        time.Time
	RefreshExpiresAt *time.Time
	Account          string
	SignedInAt       time.Time
	RefreshedAt      *time.Time
}

// claudeLogin holds the Claude Login Sextant reads usage with (ADR 0009). It
// is the Login's only holder: every renewal rotates the refresh token, so a
// second copy anywhere would invalidate this one.
type claudeLogin struct {
	store     *store
	tokenURL  string
	apiURL    string
	publicURL string
	http      *http.Client

	mu      sync.Mutex
	pending map[string]claudeSignIn // by OAuth state
}

// claudeSignIn is a started sign-in awaiting its authorization code.
type claudeSignIn struct {
	verifier string
	expires  time.Time
}

// tokenResponse is the OAuth token endpoint's answer. Expiry instants are
// epoch milliseconds; durations are seconds.
type tokenResponse struct {
	AccessToken           string `json:"access_token"`
	RefreshToken          string `json:"refresh_token"`
	ExpiresIn             *int64 `json:"expires_in"`
	ExpiresAt             *int64 `json:"expires_at"`
	RefreshTokenExpiresIn *int64 `json:"refresh_token_expires_in"`
	RefreshTokenExpiresAt *int64 `json:"refresh_token_expires_at"`
}

func (t tokenResponse) expiresAt(now time.Time) time.Time {
	switch {
	case t.ExpiresAt != nil:
		return time.UnixMilli(*t.ExpiresAt)
	case t.ExpiresIn != nil:
		return now.Add(time.Duration(*t.ExpiresIn) * time.Second)
	}
	return now.Add(8 * time.Hour)
}

func (t tokenResponse) refreshExpiresAt(now time.Time) *time.Time {
	var at time.Time
	switch {
	case t.RefreshTokenExpiresAt != nil:
		at = time.UnixMilli(*t.RefreshTokenExpiresAt)
	case t.RefreshTokenExpiresIn != nil && *t.RefreshTokenExpiresIn > 0:
		at = now.Add(time.Duration(*t.RefreshTokenExpiresIn) * time.Second)
	default:
		return nil
	}
	return &at
}

// signInHint says where to sign in again.
func (l *claudeLogin) signInHint() string {
	if l.publicURL == "" {
		return "sign in on Sextant's " + claudeLoginPage + " page"
	}
	return "sign in at " + strings.TrimRight(l.publicURL, "/") + claudeLoginPage
}

// accessToken returns a usable access token, renewing the Login first if its
// token is near expiry or is rejected, the token the caller saw rejected
// ("" for none).
func (l *claudeLogin) accessToken(ctx context.Context, now time.Time, rejected string) (string, error) {
	rec, err := l.store.claudeLogin(ctx)
	if err != nil {
		return "", err
	}
	if rec == nil {
		return "", fmt.Errorf("claude: no Claude Login; %s", l.signInHint())
	}
	if rec.AccessToken != rejected && rec.ExpiresAt.Sub(now) > claudeRefreshMargin {
		return rec.AccessToken, nil
	}
	return l.renew(ctx, now, rejected)
}

// renew exchanges the refresh token for a new access token and stores the
// rotated pair. The row stays locked meanwhile, so a second Sextant (an
// overlapping rollout) waits and then uses the renewed token instead of
// spending the old refresh token again.
func (l *claudeLogin) renew(ctx context.Context, now time.Time, rejected string) (string, error) {
	var token string
	err := pgx.BeginFunc(ctx, l.store.pool, func(tx pgx.Tx) error {
		var rec claudeLoginRecord
		err := tx.QueryRow(ctx, `SELECT access_token, refresh_token, expires_at, refresh_expires_at
			FROM claude_login FOR UPDATE`).Scan(&rec.AccessToken, &rec.RefreshToken, &rec.ExpiresAt, &rec.RefreshExpiresAt)
		if errors.Is(err, pgx.ErrNoRows) {
			return fmt.Errorf("claude: no Claude Login; %s", l.signInHint())
		}
		if err != nil {
			return err
		}
		if rec.AccessToken != rejected && rec.ExpiresAt.Sub(now) > claudeRefreshMargin {
			token = rec.AccessToken
			return nil
		}
		var t tokenResponse
		if err := l.postToken(ctx, map[string]string{
			"grant_type":    "refresh_token",
			"client_id":     claudeOAuthClientID,
			"refresh_token": rec.RefreshToken,
		}, &t); err != nil {
			if rec.RefreshExpiresAt != nil && !now.Before(*rec.RefreshExpiresAt) {
				return fmt.Errorf("claude: the Claude Login expired %s; %s", rec.RefreshExpiresAt.UTC().Format(time.RFC3339), l.signInHint())
			}
			return fmt.Errorf("claude: renew the Claude Login: %w; if this persists, %s", err, l.signInHint())
		}
		refresh := t.RefreshToken
		if refresh == "" {
			refresh = rec.RefreshToken
		}
		refreshExpires := t.refreshExpiresAt(now)
		if refreshExpires == nil {
			refreshExpires = rec.RefreshExpiresAt
		}
		token = t.AccessToken
		_, err = tx.Exec(ctx, `UPDATE claude_login SET access_token = $1, refresh_token = $2,
			expires_at = $3, refresh_expires_at = $4, refreshed_at = $5`,
			t.AccessToken, refresh, t.expiresAt(now), refreshExpires, now)
		return err
	})
	return token, err
}

// startSignIn begins a sign-in and returns the URL to open in a browser.
func (l *claudeLogin) startSignIn(now time.Time) (string, error) {
	verifier, err := randomToken()
	if err != nil {
		return "", err
	}
	state, err := randomToken()
	if err != nil {
		return "", err
	}
	challenge := sha256.Sum256([]byte(verifier))

	l.mu.Lock()
	if l.pending == nil {
		l.pending = map[string]claudeSignIn{}
	}
	for s, p := range l.pending {
		if now.After(p.expires) {
			delete(l.pending, s)
		}
	}
	l.pending[state] = claudeSignIn{verifier: verifier, expires: now.Add(claudeSignInTTL)}
	l.mu.Unlock()

	q := url.Values{
		"code":                  {"true"},
		"client_id":             {claudeOAuthClientID},
		"response_type":         {"code"},
		"redirect_uri":          {claudeOAuthRedirectURI},
		"scope":                 {claudeOAuthScopes},
		"code_challenge":        {base64.RawURLEncoding.EncodeToString(challenge[:])},
		"code_challenge_method": {"S256"},
		"state":                 {state},
	}
	return claudeOAuthAuthorize + "?" + q.Encode(), nil
}

// finishSignIn exchanges the code Anthropic's page showed (pasted as
// "code#state", or as the whole callback URL) for a new Login, replacing any
// stored one.
func (l *claudeLogin) finishSignIn(ctx context.Context, now time.Time, input string) error {
	code, state := parseAuthorizationCode(input)
	if code == "" {
		return errors.New("paste the code Claude showed after you signed in")
	}
	l.mu.Lock()
	p, ok := l.pending[state]
	if ok {
		delete(l.pending, state)
	}
	l.mu.Unlock()
	if !ok || now.After(p.expires) {
		return errors.New("this sign-in is unknown or expired; start a new one")
	}

	var t tokenResponse
	if err := l.postToken(ctx, map[string]string{
		"grant_type":    "authorization_code",
		"client_id":     claudeOAuthClientID,
		"code":          code,
		"redirect_uri":  claudeOAuthRedirectURI,
		"code_verifier": p.verifier,
		"state":         state,
	}, &t); err != nil {
		return fmt.Errorf("exchange the code: %w", err)
	}
	if t.RefreshToken == "" {
		return errors.New("exchange the code: Anthropic returned no refresh token")
	}
	account := l.account(ctx, t.AccessToken)
	_, err := l.store.pool.Exec(ctx, `INSERT INTO claude_login
			(access_token, refresh_token, expires_at, refresh_expires_at, account, signed_in_at)
		VALUES ($1, $2, $3, $4, $5, $6)
		ON CONFLICT (id) DO UPDATE SET access_token = excluded.access_token,
			refresh_token = excluded.refresh_token, expires_at = excluded.expires_at,
			refresh_expires_at = excluded.refresh_expires_at, account = excluded.account,
			signed_in_at = excluded.signed_in_at, refreshed_at = NULL`,
		t.AccessToken, t.RefreshToken, t.expiresAt(now), t.refreshExpiresAt(now), account, now)
	return err
}

// account names the signed-in Claude account (its email), or "" if Anthropic
// won't say; it is only shown on the sign-in page.
func (l *claudeLogin) account(ctx context.Context, token string) string {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(l.apiURL, "/")+claudeProfilePath, nil)
	if err != nil {
		return ""
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("anthropic-beta", claudeOAuthBeta)
	req.Header.Set("User-Agent", claudeUserAgent)
	resp, err := l.http.Do(req)
	if err != nil {
		return ""
	}
	defer resp.Body.Close()
	var profile struct {
		Account struct {
			Email string `json:"email"`
		} `json:"account"`
	}
	if resp.StatusCode != http.StatusOK || json.NewDecoder(resp.Body).Decode(&profile) != nil {
		return ""
	}
	return profile.Account.Email
}

// postToken calls the OAuth token endpoint. Its error never carries a token:
// a failure's body is Anthropic's error description.
func (l *claudeLogin) postToken(ctx context.Context, body map[string]string, into *tokenResponse) error {
	raw, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, l.tokenURL, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", claudeUserAgent)
	resp, err := l.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 300))
		return fmt.Errorf("HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(msg)))
	}
	if err := json.NewDecoder(resp.Body).Decode(into); err != nil {
		return fmt.Errorf("decode token response: %w", err)
	}
	if into.AccessToken == "" {
		return errors.New("token response has no access token")
	}
	return nil
}

// parseAuthorizationCode accepts "code#state", "code&state=…" or the whole
// callback URL.
func parseAuthorizationCode(input string) (code, state string) {
	input = strings.TrimSpace(input)
	if u, err := url.Parse(input); err == nil && u.Scheme != "" {
		frag, _ := url.ParseQuery(u.Fragment)
		code, state = u.Query().Get("code"), u.Query().Get("state")
		if code == "" {
			code = frag.Get("code")
		}
		if state == "" {
			state = frag.Get("state")
		}
		return code, state
	}
	code, state, _ = strings.Cut(input, "#")
	if c, rest, ok := strings.Cut(code, "&"); ok {
		code = c
		if q, _ := url.ParseQuery(rest); q.Get("state") != "" {
			state = q.Get("state")
		}
	}
	return strings.TrimSpace(code), strings.TrimSpace(state)
}

func randomToken() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// claudeLogin returns the stored Login, or nil if there is none.
func (s *store) claudeLogin(ctx context.Context) (*claudeLoginRecord, error) {
	var rec claudeLoginRecord
	var account *string
	err := s.pool.QueryRow(ctx, `SELECT access_token, refresh_token, expires_at, refresh_expires_at,
			account, signed_in_at, refreshed_at FROM claude_login`).
		Scan(&rec.AccessToken, &rec.RefreshToken, &rec.ExpiresAt, &rec.RefreshExpiresAt, &account, &rec.SignedInAt, &rec.RefreshedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if account != nil {
		rec.Account = *account
	}
	return &rec, nil
}
