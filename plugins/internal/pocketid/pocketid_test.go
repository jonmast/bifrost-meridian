package pocketid_test

import (
	"bytes"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"io"
	"maps"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/jonmast/bifrost-meridian/plugins/internal/pocketid"
	"github.com/jonmast/bifrost-meridian/plugins/internal/testutil"
	"github.com/maximhq/bifrost/core/schemas"
)

const (
	testSetupToken = "setup-token-for-tests"
	testAudience   = "https://bifrost.example.com"
)

// testKeys generates the RSA keys once per test binary: 2048-bit generation is
// slow enough to dominate the suite.
type testKeys struct {
	primary *rsa.PrivateKey
	other   *rsa.PrivateKey
}

var keys = sync.OnceValue(func() *testKeys {
	primary, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		panic(err)
	}
	other, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		panic(err)
	}
	return &testKeys{primary: primary, other: other}
})

func writeJSON(w http.ResponseWriter, value any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(value)
}

func jwk(kid string, key *rsa.PublicKey) map[string]any {
	return map[string]any{
		"kty": "RSA",
		"use": "sig",
		"kid": kid,
		"n":   base64.RawURLEncoding.EncodeToString(key.N.Bytes()),
		"e":   base64.RawURLEncoding.EncodeToString(big.NewInt(int64(key.E)).Bytes()),
	}
}

// fakeIssuer serves an OIDC discovery document and a JWKS.
type fakeIssuer struct {
	server *httptest.Server

	keys     map[string]*rsa.PublicKey
	requests atomic.Int32

	mu              sync.Mutex
	discoveryIssuer string
	jwksURI         string
	discoveryStatus int
	jwksStatus      int

	closeOnce sync.Once
}

func newFakeIssuer(t *testing.T, signingKeys map[string]*rsa.PublicKey) *fakeIssuer {
	t.Helper()
	f := &fakeIssuer{keys: signingKeys}
	mux := http.NewServeMux()
	mux.HandleFunc("/.well-known/openid-configuration", func(w http.ResponseWriter, _ *http.Request) {
		f.requests.Add(1)
		f.mu.Lock()
		issuer, jwksURI, status := f.discoveryIssuer, f.jwksURI, f.discoveryStatus
		f.mu.Unlock()
		if status != 0 {
			w.WriteHeader(status)
			return
		}
		if issuer == "" {
			issuer = f.server.URL
		}
		if jwksURI == "" {
			jwksURI = f.server.URL + "/jwks"
		}
		writeJSON(w, map[string]any{"issuer": issuer, "jwks_uri": jwksURI})
	})
	mux.HandleFunc("/jwks", func(w http.ResponseWriter, _ *http.Request) {
		f.requests.Add(1)
		f.mu.Lock()
		status := f.jwksStatus
		f.mu.Unlock()
		if status != 0 {
			w.WriteHeader(status)
			return
		}
		jwks := make([]map[string]any, 0, len(f.keys))
		for kid, key := range f.keys {
			jwks = append(jwks, jwk(kid, key))
		}
		writeJSON(w, map[string]any{"keys": jwks})
	})
	f.server = httptest.NewServer(mux)
	t.Cleanup(f.close)
	return f
}

func (f *fakeIssuer) URL() string { return f.server.URL }

func (f *fakeIssuer) close() {
	f.closeOnce.Do(f.server.Close)
}

func (f *fakeIssuer) requestsSeen() int { return int(f.requests.Load()) }

// managedKey is one Virtual Key the fake management API knows about.
type managedKey struct {
	name     string
	value    string
	inactive bool
}

// gatewayRequest records what the Plugin asked the management API.
type gatewayRequest struct {
	search string
	limit  string
	token  string
}

// fakeGateway serves the governance Virtual Key list endpoint.
type fakeGateway struct {
	server *httptest.Server

	token string

	mu       sync.Mutex
	keys     []managedKey
	status   int
	requests []gatewayRequest

	closeOnce sync.Once
}

func newFakeGateway(t *testing.T, token string, virtualKeys ...managedKey) *fakeGateway {
	t.Helper()
	f := &fakeGateway{token: token, keys: virtualKeys}
	f.server = httptest.NewServer(http.HandlerFunc(f.handle))
	t.Cleanup(f.close)
	return f
}

func (f *fakeGateway) URL() string { return f.server.URL }

func (f *fakeGateway) close() {
	f.closeOnce.Do(f.server.Close)
}

func (f *fakeGateway) setStatus(status int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.status = status
}

func (f *fakeGateway) handle(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/api/governance/virtual-keys" {
		http.NotFound(w, r)
		return
	}

	f.mu.Lock()
	f.requests = append(f.requests, gatewayRequest{
		search: r.URL.Query().Get("search"),
		limit:  r.URL.Query().Get("limit"),
		token:  r.Header.Get("X-Bifrost-Setup-Token"),
	})
	status := f.status
	keys := append([]managedKey(nil), f.keys...)
	f.mu.Unlock()

	if r.Header.Get("X-Bifrost-Setup-Token") != f.token {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	if status != 0 {
		w.WriteHeader(status)
		return
	}

	search := strings.ToLower(r.URL.Query().Get("search"))
	type entry struct {
		Name     string `json:"name"`
		Value    string `json:"value"`
		IsActive *bool  `json:"is_active,omitempty"`
	}
	entries := make([]entry, 0, len(keys))
	for _, key := range keys {
		if search != "" && !strings.Contains(strings.ToLower(key.name), search) {
			continue
		}
		e := entry{Name: key.name, Value: key.value}
		if key.inactive {
			inactive := false
			e.IsActive = &inactive
		}
		entries = append(entries, e)
	}
	writeJSON(w, map[string]any{"virtual_keys": entries, "count": len(entries), "total_count": len(entries)})
}

func (f *fakeGateway) requestsSeen() []gatewayRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]gatewayRequest(nil), f.requests...)
}

// configMapping mirrors one entry of the Plugin's mappings config.
type configMapping struct {
	subject    string
	clientID   string
	virtualKey string
}

var (
	teamA = managedKey{name: "team-a", value: "sk-bf-team-a-value"}
	teamB = managedKey{name: "team-b", value: "sk-bf-team-b-value"}
	teamC = managedKey{name: "team-c", value: "sk-bf-team-c-value"}
)

func defaultVirtualKeys() []managedKey {
	return []managedKey{
		teamA,
		teamB,
		teamC,
		{name: "team-inactive", value: "sk-bf-team-inactive-value", inactive: true},
	}
}

func defaultMappings() []configMapping {
	return []configMapping{
		{subject: "user-1", clientID: "client-a", virtualKey: teamA.name},
		{subject: "user-2", clientID: "client-a", virtualKey: teamB.name},
		{subject: "user-1", clientID: "client-b", virtualKey: teamC.name},
		{subject: "user-3", clientID: "client-a", virtualKey: "team-missing"},
		{subject: "user-4", clientID: "client-a", virtualKey: "team-inactive"},
	}
}

type harnessConfig struct {
	omitGatewayURL bool
	appPort        string
	setupToken     string
	mappings       []configMapping
	virtualKeys    []managedKey
}

// harness wires the Plugin to fake Pocket ID and management API servers.
type harness struct {
	t       *testing.T
	issuer  *fakeIssuer
	gateway *fakeGateway
	logs    *bytes.Buffer
	plugin  *pocketid.Plugin
}

func newHarness(t *testing.T, opts ...func(*harnessConfig)) *harness {
	t.Helper()
	cfg := harnessConfig{
		setupToken:  testSetupToken,
		mappings:    defaultMappings(),
		virtualKeys: defaultVirtualKeys(),
	}
	for _, opt := range opts {
		opt(&cfg)
	}

	testRSA := keys()
	issuer := newFakeIssuer(t, map[string]*rsa.PublicKey{
		"key-1": &testRSA.primary.PublicKey,
		"key-2": &testRSA.other.PublicKey,
	})
	gateway := newFakeGateway(t, cfg.setupToken, cfg.virtualKeys...)
	if cfg.omitGatewayURL && cfg.appPort == "" {
		parsed, err := url.Parse(gateway.URL())
		if err != nil {
			t.Fatalf("parse gateway URL: %v", err)
		}
		cfg.appPort = parsed.Port()
	}

	raw := map[string]any{
		"issuer":   issuer.URL(),
		"audience": testAudience,
		"mappings": mappingsConfig(cfg.mappings),
	}
	if !cfg.omitGatewayURL {
		raw["gateway_url"] = gateway.URL()
	}
	getenv := func(name string) string {
		switch name {
		case "BIFROST_SETUP_TOKEN":
			return cfg.setupToken
		case "APP_PORT":
			return cfg.appPort
		}
		return ""
	}

	logs := &bytes.Buffer{}
	plugin, err := pocketid.New(raw, getenv, logs)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	return &harness{t: t, issuer: issuer, gateway: gateway, logs: logs, plugin: plugin}
}

func mappingsConfig(mappings []configMapping) []any {
	out := make([]any, 0, len(mappings))
	for _, m := range mappings {
		out = append(out, map[string]any{
			"subject":     m.subject,
			"client_id":   m.clientID,
			"virtual_key": m.virtualKey,
		})
	}
	return out
}

type tokenClaims struct {
	jwt.RegisteredClaims
	ClientID string `json:"client_id"`
}

// token mints a valid token for this harness, with tweaks applied first.
func (h *harness) token(tweaks ...func(*tokenClaims)) string {
	claims := tokenClaims{
		RegisteredClaims: jwt.RegisteredClaims{
			Issuer:    h.issuer.URL(),
			Audience:  jwt.ClaimStrings{testAudience},
			Subject:   "user-1",
			IssuedAt:  jwt.NewNumericDate(time.Now()),
			ExpiresAt: jwt.NewNumericDate(time.Now().Add(time.Hour)),
		},
		ClientID: "client-a",
	}
	for _, tweak := range tweaks {
		tweak(&claims)
	}
	return h.sign(jwt.SigningMethodRS256, keys().primary, "key-1", claims)
}

func (h *harness) sign(method jwt.SigningMethod, key any, kid string, claims jwt.Claims) string {
	h.t.Helper()
	token := jwt.NewWithClaims(method, claims)
	if kid != "" {
		token.Header["kid"] = kid
	}
	signed, err := token.SignedString(key)
	if err != nil {
		h.t.Fatalf("sign token: %v", err)
	}
	return signed
}

func newRequest(headers map[string]string) *schemas.HTTPRequest {
	return &schemas.HTTPRequest{Method: http.MethodPost, Path: "/v1/chat/completions", Headers: headers}
}

func (h *harness) call(req *schemas.HTTPRequest) *schemas.HTTPResponse {
	h.t.Helper()
	resp, err := h.plugin.HTTPTransportPreAuthHook(testutil.NewContext(), req)
	if err != nil {
		h.t.Fatalf("hook returned error: %v", err)
	}
	return resp
}

type errorEnvelope struct {
	Error struct {
		Type    string `json:"type"`
		Message string `json:"message"`
	} `json:"error"`
}

func decodeErrorBody(t *testing.T, resp *schemas.HTTPResponse) errorEnvelope {
	t.Helper()
	var body errorEnvelope
	if err := json.Unmarshal(resp.Body, &body); err != nil {
		t.Fatalf("response body is not JSON: %v\n%s", err, resp.Body)
	}
	return body
}

func (h *harness) logLines() []map[string]any {
	h.t.Helper()
	var lines []map[string]any
	for _, line := range strings.Split(strings.TrimSpace(h.logs.String()), "\n") {
		if line == "" {
			continue
		}
		var entry map[string]any
		if err := json.Unmarshal([]byte(line), &entry); err != nil {
			h.t.Fatalf("log line is not JSON: %v\n%s", err, line)
		}
		lines = append(lines, entry)
	}
	return lines
}

func baseConfig() map[string]any {
	return map[string]any{
		"issuer":      "https://id.example.com",
		"audience":    testAudience,
		"gateway_url": "http://127.0.0.1:8080",
		"mappings": []any{
			map[string]any{"subject": "user-1", "client_id": "client-a", "virtual_key": "team-a"},
		},
	}
}

func envWith(token string) func(string) string {
	return func(name string) string {
		if name == "BIFROST_SETUP_TOKEN" {
			return token
		}
		return ""
	}
}

func TestNewAcceptsConfigAsMap(t *testing.T) {
	if _, err := pocketid.New(baseConfig(), envWith(testSetupToken), io.Discard); err != nil {
		t.Fatalf("New: %v", err)
	}
}

func TestNewAcceptsConfigAsJSONString(t *testing.T) {
	data, err := json.Marshal(baseConfig())
	if err != nil {
		t.Fatalf("marshal config: %v", err)
	}
	if _, err := pocketid.New(string(data), envWith(testSetupToken), io.Discard); err != nil {
		t.Fatalf("New: %v", err)
	}
}

func TestNewRejectsBadConfig(t *testing.T) {
	tests := []struct {
		name   string
		config func() any
		env    func(string) string
	}{
		{name: "nil config", config: func() any { return nil }, env: envWith(testSetupToken)},
		{name: "non-object config", config: func() any { return 42 }, env: envWith(testSetupToken)},
		{name: "empty string config", config: func() any { return "  " }, env: envWith(testSetupToken)},
		{name: "missing issuer", config: func() any {
			c := baseConfig()
			delete(c, "issuer")
			return c
		}, env: envWith(testSetupToken)},
		{name: "issuer without scheme", config: func() any {
			c := baseConfig()
			c["issuer"] = "id.example.com"
			return c
		}, env: envWith(testSetupToken)},
		{name: "issuer with ftp scheme", config: func() any {
			c := baseConfig()
			c["issuer"] = "ftp://id.example.com"
			return c
		}, env: envWith(testSetupToken)},
		{name: "missing audience", config: func() any {
			c := baseConfig()
			delete(c, "audience")
			return c
		}, env: envWith(testSetupToken)},
		{name: "no mappings", config: func() any {
			c := baseConfig()
			c["mappings"] = []any{}
			return c
		}, env: envWith(testSetupToken)},
		{name: "mapping missing subject", config: func() any {
			c := baseConfig()
			c["mappings"] = []any{map[string]any{"client_id": "client-a", "virtual_key": "team-a"}}
			return c
		}, env: envWith(testSetupToken)},
		{name: "mapping missing client_id", config: func() any {
			c := baseConfig()
			c["mappings"] = []any{map[string]any{"subject": "user-1", "virtual_key": "team-a"}}
			return c
		}, env: envWith(testSetupToken)},
		{name: "mapping missing virtual_key", config: func() any {
			c := baseConfig()
			c["mappings"] = []any{map[string]any{"subject": "user-1", "client_id": "client-a"}}
			return c
		}, env: envWith(testSetupToken)},
		{name: "duplicate mapping", config: func() any {
			c := baseConfig()
			c["mappings"] = []any{
				map[string]any{"subject": "user-1", "client_id": "client-a", "virtual_key": "team-a"},
				map[string]any{"subject": "user-1", "client_id": "client-a", "virtual_key": "team-b"},
			}
			return c
		}, env: envWith(testSetupToken)},
		{name: "unknown top-level field", config: func() any {
			c := baseConfig()
			c["isuer"] = "https://typo.example.com"
			return c
		}, env: envWith(testSetupToken)},
		{name: "unknown mapping field", config: func() any {
			c := baseConfig()
			c["mappings"] = []any{map[string]any{
				"subject": "user-1", "client_id": "client-a", "client-id": "client-a", "virtual_key": "team-a",
			}}
			return c
		}, env: envWith(testSetupToken)},
		{name: "gateway_url without scheme", config: func() any {
			c := baseConfig()
			c["gateway_url"] = "127.0.0.1:8080"
			return c
		}, env: envWith(testSetupToken)},
		{name: "gateway_url with ftp scheme", config: func() any {
			c := baseConfig()
			c["gateway_url"] = "ftp://127.0.0.1:8080"
			return c
		}, env: envWith(testSetupToken)},
		{name: "setup token unset", config: func() any { return baseConfig() }, env: envWith("")},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			_, err := pocketid.New(test.config(), test.env, io.Discard)
			if err == nil {
				t.Fatal("New accepted bad config")
			}
			if !strings.HasPrefix(err.Error(), "pocket-id config: ") {
				t.Fatalf("error %q is not prefixed with the plugin name", err)
			}
			if strings.Contains(err.Error(), testSetupToken) {
				t.Fatalf("error leaks the setup token: %q", err)
			}
		})
	}
}

func TestNewAcceptsConfigWithoutGatewayURL(t *testing.T) {
	cfg := baseConfig()
	delete(cfg, "gateway_url")
	if _, err := pocketid.New(cfg, envWith(testSetupToken), io.Discard); err != nil {
		t.Fatalf("New: %v", err)
	}
}

func headerValues(headers map[string]string, name string) []string {
	var values []string
	for key, value := range headers {
		if strings.EqualFold(key, name) {
			values = append(values, value)
		}
	}
	return values
}

func TestRequestsWithoutPocketIDTokenPassThrough(t *testing.T) {
	tests := []struct {
		name    string
		headers map[string]string
	}{
		{name: "no credentials", headers: map[string]string{}},
		{name: "pasted virtual key in authorization", headers: map[string]string{"Authorization": "Bearer sk-bf-pasted"}},
		{name: "pasted virtual key in x-api-key", headers: map[string]string{"X-Api-Key": "sk-bf-pasted"}},
		{name: "pasted virtual key in both headers", headers: map[string]string{"Authorization": "Bearer sk-bf-pasted", "X-Api-Key": "sk-bf-pasted"}},
		{name: "basic authorization", headers: map[string]string{"Authorization": "Basic dXNlcjpwYXNz"}},
		{name: "opaque x-api-key", headers: map[string]string{"X-Api-Key": "not-a-jwt"}},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			h := newHarness(t)
			req := newRequest(maps.Clone(test.headers))
			before := maps.Clone(req.Headers)

			if resp := h.call(req); resp != nil {
				t.Fatalf("response = %+v, want nil", resp)
			}
			if !maps.Equal(req.Headers, before) {
				t.Fatalf("headers = %v, want untouched %v", req.Headers, before)
			}
			if n := len(h.gateway.requestsSeen()); n != 0 {
				t.Fatalf("management API calls = %d, want 0", n)
			}
			if n := h.issuer.requestsSeen(); n != 0 {
				t.Fatalf("issuer requests = %d, want 0", n)
			}
		})
	}
}

func TestValidTokenInAuthorizationHeaderIsSwappedForVirtualKey(t *testing.T) {
	h := newHarness(t)
	req := newRequest(map[string]string{"Authorization": "Bearer " + h.token()})

	if resp := h.call(req); resp != nil {
		t.Fatalf("response = %+v, want nil", resp)
	}
	if got := headerValues(req.Headers, "x-bf-vk"); !slices.Equal(got, []string{teamA.value}) {
		t.Fatalf("x-bf-vk = %v, want [%s]", got, teamA.value)
	}
	if got, ok := req.Headers["Authorization"]; !ok || got != "" {
		t.Fatalf("Authorization = %q (present %v), want present and empty", got, ok)
	}
}

func TestValidTokenInAPIKeyHeaderIsSwappedForVirtualKey(t *testing.T) {
	h := newHarness(t)
	req := newRequest(map[string]string{"X-Api-Key": h.token()})

	if resp := h.call(req); resp != nil {
		t.Fatalf("response = %+v, want nil", resp)
	}
	if got := headerValues(req.Headers, "x-bf-vk"); !slices.Equal(got, []string{teamA.value}) {
		t.Fatalf("x-bf-vk = %v, want [%s]", got, teamA.value)
	}
	if got, ok := req.Headers["X-Api-Key"]; !ok || got != "" {
		t.Fatalf("X-Api-Key = %q (present %v), want present and empty", got, ok)
	}
}

func TestSameTokenInBothHeadersIsSwappedAndBothAreBlanked(t *testing.T) {
	h := newHarness(t)
	token := h.token()
	req := newRequest(map[string]string{"Authorization": "Bearer " + token, "X-Api-Key": token})

	if resp := h.call(req); resp != nil {
		t.Fatalf("response = %+v, want nil", resp)
	}
	if got := headerValues(req.Headers, "x-bf-vk"); !slices.Equal(got, []string{teamA.value}) {
		t.Fatalf("x-bf-vk = %v, want [%s]", got, teamA.value)
	}
	for _, header := range []string{"Authorization", "X-Api-Key"} {
		if got, ok := req.Headers[header]; !ok || got != "" {
			t.Fatalf("%s = %q (present %v), want present and empty", header, got, ok)
		}
	}
}

func TestDifferentTokensInBothHeadersAreRejected(t *testing.T) {
	h := newHarness(t)
	req := newRequest(map[string]string{
		"Authorization": "Bearer " + h.token(),
		"X-Api-Key":     h.token(func(c *tokenClaims) { c.Subject = "user-2" }),
	})

	resp := h.call(req)
	if resp == nil {
		t.Fatal("response = nil, want 401")
	}
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", resp.StatusCode)
	}
	if got := decodeErrorBody(t, resp).Error.Message; !strings.Contains(got, "conflicting tokens") {
		t.Fatalf("message = %q, want it to name conflicting tokens", got)
	}
	if n := len(h.gateway.requestsSeen()); n != 0 {
		t.Fatalf("management API calls = %d, want 0", n)
	}
	assertLogsKeepSecrets(t, h, req.Headers["Authorization"], req.Headers["X-Api-Key"])
	lines := h.logLines()
	if len(lines) != 1 || lines[0]["reason"] != "conflicting tokens" {
		t.Fatalf("logs = %v, want one conflicting tokens line", lines)
	}
}

func TestExistingVirtualKeyHeaderIsReplaced(t *testing.T) {
	h := newHarness(t)
	req := newRequest(map[string]string{
		"Authorization": "Bearer " + h.token(),
		"X-Bf-Vk":       "sk-bf-pasted",
	})

	if resp := h.call(req); resp != nil {
		t.Fatalf("response = %+v, want nil", resp)
	}
	if _, ok := req.Headers["X-Bf-Vk"]; ok {
		t.Fatalf("old X-Bf-Vk header survived")
	}
	if got := headerValues(req.Headers, "x-bf-vk"); !slices.Equal(got, []string{teamA.value}) {
		t.Fatalf("x-bf-vk variants = %v, want exactly [%s]", got, teamA.value)
	}
}

func TestManagementAPICallCarriesTheMappedNameAndSetupToken(t *testing.T) {
	h := newHarness(t)
	if resp := h.call(newRequest(map[string]string{"Authorization": "Bearer " + h.token()})); resp != nil {
		t.Fatalf("response = %+v, want nil", resp)
	}

	seen := h.gateway.requestsSeen()
	if len(seen) != 1 {
		t.Fatalf("management API calls = %d, want 1", len(seen))
	}
	if seen[0].search != teamA.name {
		t.Fatalf("search = %q, want %q", seen[0].search, teamA.name)
	}
	if seen[0].limit != "100" {
		t.Fatalf("limit = %q, want 100", seen[0].limit)
	}
	if seen[0].token != testSetupToken {
		t.Fatalf("setup token = %q, want the configured one", seen[0].token)
	}
}

func TestMappingsAreResolvedBySubjectAndClient(t *testing.T) {
	tests := []struct {
		name    string
		tweaks  func(*tokenClaims)
		wantKey managedKey
	}{
		{name: "same subject other client", tweaks: func(c *tokenClaims) { c.ClientID = "client-b" }, wantKey: teamC},
		{name: "other subject", tweaks: func(c *tokenClaims) { c.Subject = "user-2" }, wantKey: teamB},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			h := newHarness(t)
			req := newRequest(map[string]string{"Authorization": "Bearer " + h.token(test.tweaks)})

			if resp := h.call(req); resp != nil {
				t.Fatalf("response = %+v, want nil", resp)
			}
			if got := req.Headers["x-bf-vk"]; got != test.wantKey.value {
				t.Fatalf("x-bf-vk = %q, want %q", got, test.wantKey.value)
			}
		})
	}
}

func (h *harness) callWithToken(token string) *schemas.HTTPResponse {
	return h.call(newRequest(map[string]string{"Authorization": "Bearer " + token}))
}

func expiredAt(t time.Time) func(*tokenClaims) {
	return func(c *tokenClaims) { c.ExpiresAt = jwt.NewNumericDate(t) }
}

func (h *harness) mapToken(claims jwt.MapClaims) string {
	return h.sign(jwt.SigningMethodRS256, keys().primary, "key-1", claims)
}

func (h *harness) defaultMapClaims() jwt.MapClaims {
	return jwt.MapClaims{
		"iss":       h.issuer.URL(),
		"aud":       testAudience,
		"sub":       "user-1",
		"client_id": "client-a",
		"iat":       time.Now().Unix(),
		"exp":       time.Now().Add(time.Hour).Unix(),
	}
}

func TestRejectsInvalidTokens(t *testing.T) {
	tests := []struct {
		name        string
		token       func(*harness) string
		wantMessage string
	}{
		{
			name:        "expired token",
			token:       func(h *harness) string { return h.token(expiredAt(time.Now().Add(-2 * time.Minute))) },
			wantMessage: "invalid Pocket ID token: token expired",
		},
		{
			name: "not yet valid",
			token: func(h *harness) string {
				return h.token(func(c *tokenClaims) { c.NotBefore = jwt.NewNumericDate(time.Now().Add(2 * time.Minute)) })
			},
			wantMessage: "invalid Pocket ID token: token not valid yet",
		},
		{
			name: "wrong issuer",
			token: func(h *harness) string {
				return h.token(func(c *tokenClaims) { c.Issuer = "https://evil.example.com" })
			},
			wantMessage: "invalid Pocket ID token: wrong issuer",
		},
		{
			name: "wrong audience",
			token: func(h *harness) string {
				return h.token(func(c *tokenClaims) { c.Audience = jwt.ClaimStrings{"https://other.example.com"} })
			},
			wantMessage: "invalid Pocket ID token: wrong audience",
		},
		{
			name: "signed by another key under the same kid",
			token: func(h *harness) string {
				var claims tokenClaims
				claims.Issuer = h.issuer.URL()
				claims.Audience = jwt.ClaimStrings{testAudience}
				claims.Subject = "user-1"
				claims.ClientID = "client-a"
				claims.ExpiresAt = jwt.NewNumericDate(time.Now().Add(time.Hour))
				return h.sign(jwt.SigningMethodRS256, keys().other, "key-1", claims)
			},
			wantMessage: "invalid Pocket ID token: bad signature",
		},
		{
			name: "unknown signing key",
			token: func(h *harness) string {
				return h.sign(jwt.SigningMethodRS256, keys().primary, "key-unknown", h.defaultMapClaims())
			},
			wantMessage: "invalid Pocket ID token: unknown signing key",
		},
		{
			name: "hs256 token",
			token: func(h *harness) string {
				return h.sign(jwt.SigningMethodHS256, []byte("secret"), "key-1", h.defaultMapClaims())
			},
			wantMessage: "invalid Pocket ID token: signing method not allowed",
		},
		{
			name:        "malformed token",
			token:       func(*harness) string { return "not.a.jwt" },
			wantMessage: "invalid Pocket ID token: malformed token",
		},
		{
			name:        "missing expiry",
			token:       func(h *harness) string { return h.token(func(c *tokenClaims) { c.ExpiresAt = nil }) },
			wantMessage: "invalid Pocket ID token: token has no expiry",
		},
		{
			name:        "missing subject",
			token:       func(h *harness) string { return h.token(func(c *tokenClaims) { c.Subject = "" }) },
			wantMessage: "invalid Pocket ID token: token has no subject",
		},
		{
			name:        "missing client_id",
			token:       func(h *harness) string { return h.token(func(c *tokenClaims) { c.ClientID = "" }) },
			wantMessage: "invalid Pocket ID token: token has no client_id",
		},
		{
			name:        "client not allowed",
			token:       func(h *harness) string { return h.token(func(c *tokenClaims) { c.ClientID = "client-z" }) },
			wantMessage: "invalid Pocket ID token: client not allowed",
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			h := newHarness(t)
			token := test.token(h)
			resp := h.callWithToken(token)
			if resp == nil {
				t.Fatal("response = nil, want 401")
			}
			if resp.StatusCode != http.StatusUnauthorized {
				t.Fatalf("status = %d, want 401", resp.StatusCode)
			}
			if got := decodeErrorBody(t, resp).Error.Message; got != test.wantMessage {
				t.Fatalf("message = %q, want %q", got, test.wantMessage)
			}
			if n := len(h.gateway.requestsSeen()); n != 0 {
				t.Fatalf("management API calls = %d, want 0", n)
			}
			assertLogsKeepSecrets(t, h, token)
			if lines := h.logLines(); len(lines) != 1 {
				t.Fatalf("log lines = %d, want 1", len(lines))
			}
		})
	}
}

func assertLogsKeepSecrets(t *testing.T, h *harness, tokens ...string) {
	t.Helper()
	logs := h.logs.String()
	secrets := []string{teamA.value, teamB.value, teamC.value, "sk-bf-team-inactive-value", testSetupToken}
	for _, token := range tokens {
		parts := strings.Split(token, ".")
		secrets = append(secrets, token, parts[len(parts)-1])
	}
	for _, secret := range secrets {
		if secret != "" && strings.Contains(logs, secret) {
			t.Fatalf("logs contain a secret: %s", logs)
		}
	}
}

func TestTokenWithinLeewayIsAccepted(t *testing.T) {
	h := newHarness(t)
	req := newRequest(map[string]string{"Authorization": "Bearer " + h.token(expiredAt(time.Now().Add(-10*time.Second)))})

	if resp := h.call(req); resp != nil {
		t.Fatalf("response = %+v, want nil", resp)
	}
	if got := req.Headers["x-bf-vk"]; got != teamA.value {
		t.Fatalf("x-bf-vk = %q, want %q", got, teamA.value)
	}
}

func TestTokenWithAudienceArrayIsAccepted(t *testing.T) {
	h := newHarness(t)
	claims := h.defaultMapClaims()
	claims["aud"] = []string{"https://other.example.com", testAudience}
	req := newRequest(map[string]string{"Authorization": "Bearer " + h.mapToken(claims)})

	if resp := h.call(req); resp != nil {
		t.Fatalf("response = %+v, want nil", resp)
	}
	if got := req.Headers["x-bf-vk"]; got != teamA.value {
		t.Fatalf("x-bf-vk = %q, want %q", got, teamA.value)
	}
}

func TestTokenWithStringAudienceIsAccepted(t *testing.T) {
	h := newHarness(t)
	req := newRequest(map[string]string{"Authorization": "Bearer " + h.mapToken(h.defaultMapClaims())})

	if resp := h.call(req); resp != nil {
		t.Fatalf("response = %+v, want nil", resp)
	}
	if got := req.Headers["x-bf-vk"]; got != teamA.value {
		t.Fatalf("x-bf-vk = %q, want %q", got, teamA.value)
	}
}

func TestRejectionLogsOneLineWithoutSecrets(t *testing.T) {
	scenarios := []struct {
		name        string
		run         func(*harness) (string, *schemas.HTTPResponse)
		wantStatus  int
		wantReason  string
		wantSubject string
	}{
		{
			name: "expired token",
			run: func(h *harness) (string, *schemas.HTTPResponse) {
				token := h.token(expiredAt(time.Now().Add(-2 * time.Minute)))
				return token, h.callWithToken(token)
			},
			wantStatus: http.StatusUnauthorized,
			wantReason: "token expired",
		},
		{
			name: "wrong audience",
			run: func(h *harness) (string, *schemas.HTTPResponse) {
				token := h.token(func(c *tokenClaims) { c.Audience = jwt.ClaimStrings{"https://other.example.com"} })
				return token, h.callWithToken(token)
			},
			wantStatus: http.StatusUnauthorized,
			wantReason: "wrong audience",
		},
		{
			name: "bad signature",
			run: func(h *harness) (string, *schemas.HTTPResponse) {
				var claims tokenClaims
				claims.Issuer = h.issuer.URL()
				claims.Audience = jwt.ClaimStrings{testAudience}
				claims.Subject = "user-1"
				claims.ClientID = "client-a"
				claims.ExpiresAt = jwt.NewNumericDate(time.Now().Add(time.Hour))
				token := h.sign(jwt.SigningMethodRS256, keys().other, "key-1", claims)
				return token, h.callWithToken(token)
			},
			wantStatus: http.StatusUnauthorized,
			wantReason: "bad signature",
		},
		{
			name: "management API non-200",
			run: func(h *harness) (string, *schemas.HTTPResponse) {
				h.gateway.setStatus(http.StatusInternalServerError)
				token := h.token()
				return token, h.callWithToken(token)
			},
			wantStatus: http.StatusServiceUnavailable,
			wantReason: "500 Internal Server Error",
		},
		{
			name: "no mapping",
			run: func(h *harness) (string, *schemas.HTTPResponse) {
				token := h.token(func(c *tokenClaims) { c.Subject = "user-9" })
				return token, h.callWithToken(token)
			},
			wantStatus:  http.StatusForbidden,
			wantReason:  "no mapping",
			wantSubject: "user-9",
		},
		{
			name: "virtual key missing",
			run: func(h *harness) (string, *schemas.HTTPResponse) {
				token := h.token(func(c *tokenClaims) { c.Subject = "user-3" })
				return token, h.callWithToken(token)
			},
			wantStatus:  http.StatusForbidden,
			wantReason:  "virtual key not found",
			wantSubject: "user-3",
		},
		{
			name: "virtual key inactive",
			run: func(h *harness) (string, *schemas.HTTPResponse) {
				token := h.token(func(c *tokenClaims) { c.Subject = "user-4" })
				return token, h.callWithToken(token)
			},
			wantStatus:  http.StatusForbidden,
			wantReason:  "virtual key inactive",
			wantSubject: "user-4",
		},
		{
			name: "management API unreachable",
			run: func(h *harness) (string, *schemas.HTTPResponse) {
				h.gateway.close()
				token := h.token()
				return token, h.callWithToken(token)
			},
			wantStatus: http.StatusServiceUnavailable,
			wantReason: "virtual key lookup unavailable",
		},
		{
			name: "issuer unreachable",
			run: func(h *harness) (string, *schemas.HTTPResponse) {
				h.issuer.close()
				token := h.token()
				return token, h.callWithToken(token)
			},
			wantStatus: http.StatusServiceUnavailable,
			wantReason: "issuer unavailable",
		},
		{
			name: "successful swap",
			run: func(h *harness) (string, *schemas.HTTPResponse) {
				token := h.token()
				return token, h.callWithToken(token)
			},
			wantStatus: 0,
		},
	}

	for _, scenario := range scenarios {
		t.Run(scenario.name, func(t *testing.T) {
			h := newHarness(t)
			token, resp := scenario.run(h)
			assertLogsKeepSecrets(t, h, token)
			logs := h.logs.String()

			lines := h.logLines()
			if scenario.wantStatus == 0 {
				if resp != nil {
					t.Fatalf("response = %+v, want nil", resp)
				}
				if len(lines) != 0 {
					t.Fatalf("logs = %v, want none", lines)
				}
				return
			}

			if resp == nil {
				t.Fatalf("response = nil, want %d", scenario.wantStatus)
			}
			if resp.StatusCode != scenario.wantStatus {
				t.Fatalf("status = %d, want %d", resp.StatusCode, scenario.wantStatus)
			}
			if len(lines) != 1 {
				t.Fatalf("log lines = %d (%s), want 1", len(lines), logs)
			}
			line := lines[0]
			if line["msg"] != "pocket-id: request rejected" {
				t.Fatalf("msg = %v", line["msg"])
			}
			if got := line["status"]; got != float64(scenario.wantStatus) {
				t.Fatalf("logged status = %v, want %d", got, scenario.wantStatus)
			}
			if got, ok := line["reason"].(string); !ok || !strings.Contains(got, scenario.wantReason) {
				t.Fatalf("logged reason = %v, want it to contain %q", line["reason"], scenario.wantReason)
			}
			wantLevel := "WARN"
			if scenario.wantStatus >= 500 {
				wantLevel = "ERROR"
			}
			if line["level"] != wantLevel {
				t.Fatalf("level = %v, want %s", line["level"], wantLevel)
			}
			wantSubject := scenario.wantSubject
			if wantSubject == "" {
				wantSubject = "user-1"
			}
			if line["sub"] != wantSubject || line["client_id"] != "client-a" {
				t.Fatalf("decoded claims not logged: %v", line)
			}
		})
	}
}

func TestValidTokenWithoutMappingIsForbidden(t *testing.T) {
	h := newHarness(t)
	req := newRequest(map[string]string{"Authorization": "Bearer " + h.token(func(c *tokenClaims) { c.Subject = "user-9" })})

	resp := h.call(req)
	if resp == nil {
		t.Fatal("response = nil, want 403")
	}
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("status = %d, want 403", resp.StatusCode)
	}
	if got := decodeErrorBody(t, resp).Error.Message; got != "no active Virtual Key is mapped to this Pocket ID user and client" {
		t.Fatalf("message = %q", got)
	}
	if n := len(h.gateway.requestsSeen()); n != 0 {
		t.Fatalf("management API calls = %d, want 0", n)
	}
	if _, ok := req.Headers["x-bf-vk"]; ok {
		t.Fatalf("x-bf-vk was set on a rejected request: %v", req.Headers)
	}
}

func TestMappedVirtualKeyMustExistAndBeActive(t *testing.T) {
	tests := []struct {
		name     string
		subject  string
		wantCall string
	}{
		{name: "mapped virtual key missing", subject: "user-3", wantCall: "team-missing"},
		{name: "mapped virtual key inactive", subject: "user-4", wantCall: "team-inactive"},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			h := newHarness(t)
			resp := h.callWithToken(h.token(func(c *tokenClaims) { c.Subject = test.subject }))
			if resp == nil {
				t.Fatal("response = nil, want 403")
			}
			if resp.StatusCode != http.StatusForbidden {
				t.Fatalf("status = %d, want 403", resp.StatusCode)
			}
			seen := h.gateway.requestsSeen()
			if len(seen) != 1 || seen[0].search != test.wantCall {
				t.Fatalf("management API calls = %v, want one for %q", seen, test.wantCall)
			}
		})
	}
}

func TestManagementAPIFailuresAreUnavailable(t *testing.T) {
	tests := []struct {
		name     string
		breakAPI func(*harness)
	}{
		{name: "unreachable", breakAPI: func(h *harness) { h.gateway.close() }},
		{name: "non-200", breakAPI: func(h *harness) { h.gateway.setStatus(http.StatusInternalServerError) }},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			h := newHarness(t)
			test.breakAPI(h)
			resp := h.callWithToken(h.token())
			if resp == nil {
				t.Fatal("response = nil, want 503")
			}
			if resp.StatusCode != http.StatusServiceUnavailable {
				t.Fatalf("status = %d, want 503", resp.StatusCode)
			}
			body := decodeErrorBody(t, resp)
			if body.Error.Type != "api_error" {
				t.Fatalf("error type = %q, want api_error", body.Error.Type)
			}
			if body.Error.Message != "Pocket ID sign-in is temporarily unavailable" {
				t.Fatalf("message = %q", body.Error.Message)
			}
		})
	}
}

func TestIssuerFailuresAreUnavailable(t *testing.T) {
	tests := []struct {
		name        string
		breakIssuer func(*fakeIssuer)
	}{
		{name: "unreachable", breakIssuer: func(i *fakeIssuer) { i.close() }},
		{name: "discovery non-200", breakIssuer: func(i *fakeIssuer) {
			i.mu.Lock()
			i.discoveryStatus = http.StatusBadGateway
			i.mu.Unlock()
		}},
		{name: "jwks non-200", breakIssuer: func(i *fakeIssuer) {
			i.mu.Lock()
			i.jwksStatus = http.StatusInternalServerError
			i.mu.Unlock()
		}},
		{name: "issuer mismatch", breakIssuer: func(i *fakeIssuer) {
			i.mu.Lock()
			i.discoveryIssuer = "https://someone-else.example.com"
			i.mu.Unlock()
		}},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			h := newHarness(t)
			test.breakIssuer(h.issuer)
			resp := h.callWithToken(h.token())
			if resp == nil {
				t.Fatal("response = nil, want 503")
			}
			if resp.StatusCode != http.StatusServiceUnavailable {
				t.Fatalf("status = %d, want 503", resp.StatusCode)
			}
			if n := len(h.gateway.requestsSeen()); n != 0 {
				t.Fatalf("management API calls = %d, want 0", n)
			}
		})
	}
}

func TestRejectionBodiesAreJSON(t *testing.T) {
	tests := []struct {
		name          string
		run           func(*harness) *schemas.HTTPResponse
		wantStatus    int
		wantType      string
		wantMessage   string
		wantChallenge bool
	}{
		{
			name: "unauthorized",
			run: func(h *harness) *schemas.HTTPResponse {
				return h.callWithToken(h.token(expiredAt(time.Now().Add(-2 * time.Minute))))
			},
			wantStatus:    http.StatusUnauthorized,
			wantType:      "authentication_error",
			wantMessage:   "invalid Pocket ID token: token expired",
			wantChallenge: true,
		},
		{
			name: "forbidden",
			run: func(h *harness) *schemas.HTTPResponse {
				return h.callWithToken(h.token(func(c *tokenClaims) { c.Subject = "user-9" }))
			},
			wantStatus:  http.StatusForbidden,
			wantType:    "permission_error",
			wantMessage: "no active Virtual Key is mapped to this Pocket ID user and client",
		},
		{
			name: "unavailable",
			run: func(h *harness) *schemas.HTTPResponse {
				h.gateway.close()
				return h.callWithToken(h.token())
			},
			wantStatus:  http.StatusServiceUnavailable,
			wantType:    "api_error",
			wantMessage: "Pocket ID sign-in is temporarily unavailable",
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			h := newHarness(t)
			resp := test.run(h)
			if resp == nil {
				t.Fatalf("response = nil, want %d", test.wantStatus)
			}
			if resp.StatusCode != test.wantStatus {
				t.Fatalf("status = %d, want %d", resp.StatusCode, test.wantStatus)
			}
			if got := resp.Headers["Content-Type"]; got != "application/json" {
				t.Fatalf("Content-Type = %q", got)
			}
			body := decodeErrorBody(t, resp)
			if body.Error.Type != test.wantType {
				t.Fatalf("error type = %q, want %q", body.Error.Type, test.wantType)
			}
			if body.Error.Message != test.wantMessage {
				t.Fatalf("message = %q, want %q", body.Error.Message, test.wantMessage)
			}
			challenge, hasChallenge := resp.Headers["WWW-Authenticate"]
			if hasChallenge != test.wantChallenge {
				t.Fatalf("WWW-Authenticate present = %v, want %v", hasChallenge, test.wantChallenge)
			}
			if hasChallenge && challenge != `Bearer error="invalid_token"` {
				t.Fatalf("WWW-Authenticate = %q", challenge)
			}
			for _, secret := range []string{"127.0.0.1", testSetupToken, teamA.value} {
				if strings.Contains(string(resp.Body), secret) {
					t.Fatalf("response body leaks %q: %s", secret, resp.Body)
				}
			}
		})
	}
}

func TestGatewayURLDefaultsToAPP_PORT(t *testing.T) {
	h := newHarness(t, func(c *harnessConfig) { c.omitGatewayURL = true })
	req := newRequest(map[string]string{"Authorization": "Bearer " + h.token()})

	if resp := h.call(req); resp != nil {
		t.Fatalf("response = %+v, want nil", resp)
	}
	if got := req.Headers["x-bf-vk"]; got != teamA.value {
		t.Fatalf("x-bf-vk = %q, want %q", got, teamA.value)
	}
	if n := len(h.gateway.requestsSeen()); n != 1 {
		t.Fatalf("management API calls = %d, want 1", n)
	}
}
