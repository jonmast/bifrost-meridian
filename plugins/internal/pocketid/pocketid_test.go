package pocketid_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strconv"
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

// fakeIssuer serves an OIDC discovery document, a JWKS and userinfo.
type fakeIssuer struct {
	server *httptest.Server

	requests         atomic.Int32
	jwksRequests     atomic.Int32
	userinfoRequests atomic.Int32

	mu              sync.Mutex
	keys            map[string]*rsa.PublicKey
	discoveryIssuer string
	jwksURI         string
	discoveryStatus int
	jwksStatus      int
	jwksGate        chan struct{}
	// usernames maps a subject to the preferred_username userinfo reports.
	usernames      map[string]string
	userinfoStatus int
	userinfoTokens []string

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
		writeJSON(w, map[string]any{"issuer": issuer, "jwks_uri": jwksURI, "userinfo_endpoint": f.server.URL + "/userinfo"})
	})
	// The fake trusts the bearer token's subject unverified: the Plugin only
	// calls userinfo with a token it has already checked.
	mux.HandleFunc("/userinfo", func(w http.ResponseWriter, r *http.Request) {
		f.userinfoRequests.Add(1)
		token := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		var claims jwt.RegisteredClaims
		if _, _, err := jwt.NewParser().ParseUnverified(token, &claims); err != nil {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		f.mu.Lock()
		f.userinfoTokens = append(f.userinfoTokens, token)
		status := f.userinfoStatus
		username, ok := f.usernames[claims.Subject]
		f.mu.Unlock()
		if status != 0 {
			w.WriteHeader(status)
			return
		}
		info := map[string]any{"sub": claims.Subject}
		if ok {
			info["preferred_username"] = username
		}
		writeJSON(w, info)
	})
	mux.HandleFunc("/jwks", func(w http.ResponseWriter, _ *http.Request) {
		f.requests.Add(1)
		f.jwksRequests.Add(1)
		f.mu.Lock()
		status := f.jwksStatus
		gate := f.jwksGate
		signingKeys := maps.Clone(f.keys)
		f.mu.Unlock()
		if gate != nil {
			<-gate
		}
		if status != 0 {
			w.WriteHeader(status)
			return
		}
		jwks := make([]map[string]any, 0, len(signingKeys))
		for kid, key := range signingKeys {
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

func (f *fakeIssuer) jwksRequestsSeen() int { return int(f.jwksRequests.Load()) }

// publish adds or replaces a signing key the issuer serves.
func (f *fakeIssuer) publish(kid string, key *rsa.PublicKey) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.keys == nil {
		f.keys = make(map[string]*rsa.PublicKey)
	}
	f.keys[kid] = key
}

// unpublish removes a signing key, as a rotation that drops the old kid would.
func (f *fakeIssuer) unpublish(kid string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.keys, kid)
}

// stallJWKS makes JWKS responses wait until the returned release function runs.
func (f *fakeIssuer) stallJWKS(t *testing.T) (release func()) {
	t.Helper()
	gate := make(chan struct{})
	f.mu.Lock()
	f.jwksGate = gate
	f.mu.Unlock()

	var once sync.Once
	release = func() { once.Do(func() { close(gate) }) }
	t.Cleanup(release)
	return release
}

// managedKey is one Virtual Key the fake management API knows about. fields
// are listed alongside the name and value, as a template's settings are.
type managedKey struct {
	name     string
	value    string
	inactive bool
	fields   map[string]any
}

// gatewayRequest records what the Plugin asked the management API.
type gatewayRequest struct {
	search string
	limit  string
	offset string
	token  string
}

// createRequest records a Virtual Key the Plugin asked the management API to create.
type createRequest struct {
	token string
	body  map[string]any
}

// fakeGateway serves the governance Virtual Key list and create endpoints.
type fakeGateway struct {
	server *httptest.Server

	token string

	mu           sync.Mutex
	keys         []managedKey
	status       int
	createStatus int
	raced        *managedKey
	requests     []gatewayRequest
	creates      []createRequest
	gate         chan struct{}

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

// remove deletes a key, as the dashboard would.
func (f *fakeGateway) remove(name string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.keys = slices.DeleteFunc(f.keys, func(key managedKey) bool { return key.name == name })
}

// deactivate marks a key inactive, as the dashboard would.
func (f *fakeGateway) deactivate(name string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := range f.keys {
		if f.keys[i].name == name {
			f.keys[i].inactive = true
		}
	}
}

// add publishes a key the management API did not list before.
func (f *fakeGateway) add(key managedKey) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.keys = append(f.keys, key)
}

// rename changes a key's name, as the dashboard would.
func (f *fakeGateway) rename(oldName, newName string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := range f.keys {
		if f.keys[i].name == oldName {
			f.keys[i].name = newName
		}
	}
}

// stall makes management API lookups wait until the returned release function
// runs, after they were recorded.
func (f *fakeGateway) stall(t *testing.T) (release func()) {
	t.Helper()
	gate := make(chan struct{})
	f.mu.Lock()
	f.gate = gate
	f.mu.Unlock()

	var once sync.Once
	release = func() { once.Do(func() { close(gate) }) }
	t.Cleanup(release)
	return release
}

func queryInt(values url.Values, name string, fallback int) int {
	raw := values.Get(name)
	if raw == "" {
		return fallback
	}
	parsed, err := strconv.Atoi(raw)
	if err != nil || parsed < 0 {
		return fallback
	}
	return parsed
}

func (f *fakeGateway) handle(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/api/governance/virtual-keys" {
		http.NotFound(w, r)
		return
	}
	if r.Method == http.MethodPost {
		f.handleCreate(w, r)
		return
	}

	f.mu.Lock()
	f.requests = append(f.requests, gatewayRequest{
		search: r.URL.Query().Get("search"),
		limit:  r.URL.Query().Get("limit"),
		offset: r.URL.Query().Get("offset"),
		token:  r.Header.Get("X-Bifrost-Setup-Token"),
	})
	gate := f.gate
	f.mu.Unlock()
	if gate != nil {
		<-gate
	}

	f.mu.Lock()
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
	limit := queryInt(r.URL.Query(), "limit", 100)
	offset := queryInt(r.URL.Query(), "offset", 0)
	matches := make([]map[string]any, 0, len(keys))
	for _, key := range keys {
		if search != "" && !strings.Contains(strings.ToLower(key.name), search) {
			continue
		}
		matches = append(matches, key.entry())
	}
	page := []map[string]any{}
	if offset < len(matches) {
		page = matches[offset:min(offset+limit, len(matches))]
	}
	writeJSON(w, map[string]any{
		"virtual_keys": page,
		"count":        len(page),
		"total_count":  len(matches),
		"limit":        limit,
		"offset":       offset,
	})
}

func (k managedKey) entry() map[string]any {
	e := maps.Clone(k.fields)
	if e == nil {
		e = map[string]any{}
	}
	e["name"], e["value"] = k.name, k.value
	if k.inactive {
		e["is_active"] = false
	}
	return e
}

// handleCreate stores the key as Bifrost would and answers with it, value
// included. A name already taken gets 409.
func (f *fakeGateway) handleCreate(w http.ResponseWriter, r *http.Request) {
	var body map[string]any
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}

	f.mu.Lock()
	defer f.mu.Unlock()
	f.creates = append(f.creates, createRequest{token: r.Header.Get("X-Bifrost-Setup-Token"), body: body})
	if r.Header.Get("X-Bifrost-Setup-Token") != f.token {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	if f.createStatus != 0 {
		// A key created elsewhere in the meantime is what makes Bifrost answer 409.
		if f.createStatus == http.StatusConflict && f.raced != nil {
			f.keys = append(f.keys, *f.raced)
		}
		w.WriteHeader(f.createStatus)
		return
	}
	name, _ := body["name"].(string)
	for _, key := range f.keys {
		if key.name == name {
			w.WriteHeader(http.StatusConflict)
			return
		}
	}
	key := managedKey{name: name, value: fmt.Sprintf("sk-bf-created-%d", len(f.creates))}
	f.keys = append(f.keys, key)
	writeJSON(w, map[string]any{"message": "Virtual key created successfully", "virtual_key": key.entry()})
}

func (f *fakeGateway) setCreateStatus(status int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.createStatus = status
}

func (f *fakeGateway) requestsSeen() []gatewayRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]gatewayRequest(nil), f.requests...)
}

func (f *fakeGateway) createsSeen() []createRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]createRequest(nil), f.creates...)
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
	autoCreate     map[string]any
	usernames      map[string]string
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
	issuer.usernames = cfg.usernames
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
	if cfg.autoCreate != nil {
		raw["auto_create"] = cfg.autoCreate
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

// respond runs the response-headers hook on req as authentication saw it, with
// header names canonicalised the way fasthttp does. It also asserts the hook
// left the response headers alone.
func (h *harness) respond(req *schemas.HTTPRequest, status int) {
	h.t.Helper()
	var headers map[string]string
	if req != nil {
		headers = make(map[string]string, len(req.Headers))
		for key, value := range req.Headers {
			headers[http.CanonicalHeaderKey(key)] = value
		}
	}
	forwarded := &schemas.HTTPRequest{Method: http.MethodPost, Path: "/v1/chat/completions", Headers: headers}
	resp := &schemas.HTTPResponseMetadata{StatusCode: status, Headers: map[string]string{}}
	if err := h.plugin.HTTPTransportResponseHeadersHook(testutil.NewContext(), forwarded, resp); err != nil {
		h.t.Fatalf("response hook returned error: %v", err)
	}
	if len(resp.Headers) != 0 {
		h.t.Fatalf("response hook changed headers: %v", resp.Headers)
	}
}

// rejectionReasons lists the reasons the Plugin logged for rejected requests.
func (h *harness) rejectionReasons() []string {
	var reasons []string
	for _, line := range h.logLines() {
		if reason, ok := line["reason"].(string); ok {
			reasons = append(reasons, reason)
		}
	}
	return reasons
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
		{name: "auto_create missing template", config: func() any {
			return withAutoCreate(func(a map[string]any) { delete(a, "template") })
		}, env: envWith(testSetupToken)},
		{name: "auto_create without clients", config: func() any {
			return withAutoCreate(func(a map[string]any) { a["clients"] = []any{} })
		}, env: envWith(testSetupToken)},
		{name: "auto_create client missing client_id", config: func() any {
			return withAutoCreate(func(a map[string]any) { a["clients"] = []any{map[string]any{"name": "Pi"}} })
		}, env: envWith(testSetupToken)},
		{name: "auto_create client missing name", config: func() any {
			return withAutoCreate(func(a map[string]any) { a["clients"] = []any{map[string]any{"client_id": "client-p"}} })
		}, env: envWith(testSetupToken)},
		{name: "auto_create duplicate client", config: func() any {
			return withAutoCreate(func(a map[string]any) {
				a["clients"] = []any{
					map[string]any{"client_id": "client-p", "name": "Pi"},
					map[string]any{"client_id": "client-p", "name": "Pi again"},
				}
			})
		}, env: envWith(testSetupToken)},
		{name: "auto_create max_machines zero", config: func() any {
			return withAutoCreate(func(a map[string]any) { a["max_machines"] = 0 })
		}, env: envWith(testSetupToken)},
		{name: "auto_create unknown field", config: func() any {
			return withAutoCreate(func(a map[string]any) { a["templte"] = "typo" })
		}, env: envWith(testSetupToken)},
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

// withAutoCreate is baseConfig with a valid auto_create and no mappings, with
// tweak applied to auto_create.
func withAutoCreate(tweak func(map[string]any)) map[string]any {
	c := baseConfig()
	delete(c, "mappings")
	auto := map[string]any{
		"template": "template",
		"clients":  []any{map[string]any{"client_id": "client-p", "name": "Pi"}},
	}
	tweak(auto)
	c["auto_create"] = auto
	return c
}

func TestNewAcceptsAutoCreateWithoutMappings(t *testing.T) {
	if _, err := pocketid.New(withAutoCreate(func(map[string]any) {}), envWith(testSetupToken), io.Discard); err != nil {
		t.Fatalf("New: %v", err)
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

// waitFor polls cond until it holds, failing the test after a short deadline.
func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// keyClock pins the signing-key cache's clock to start and returns advance,
// which moves it forward.
func (h *harness) keyClock(start time.Time) (advance func(time.Duration)) {
	var mu sync.Mutex
	now := start
	pocketid.SetKeyClock(h.plugin, func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return now
	})
	return func(d time.Duration) {
		mu.Lock()
		defer mu.Unlock()
		now = now.Add(d)
	}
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

func TestRepeatTokenMakesNoFurtherCalls(t *testing.T) {
	h := newHarness(t)
	token := h.token()

	req := newRequest(map[string]string{"Authorization": "Bearer " + token})
	if resp := h.call(req); resp != nil {
		t.Fatalf("first response = %+v, want nil", resp)
	}
	issuerRequests := h.issuer.requestsSeen()
	if issuerRequests != 2 {
		t.Fatalf("issuer requests = %d, want discovery plus JWKS", issuerRequests)
	}

	for i := 0; i < 4; i++ {
		req := newRequest(map[string]string{"Authorization": "Bearer " + token})
		if resp := h.call(req); resp != nil {
			t.Fatalf("repeat %d response = %+v, want nil", i+2, resp)
		}
		if got := req.Headers["x-bf-vk"]; got != teamA.value {
			t.Fatalf("repeat %d x-bf-vk = %q, want %q", i+2, got, teamA.value)
		}
	}
	if n := h.issuer.requestsSeen(); n != issuerRequests {
		t.Fatalf("issuer requests after repeats = %d, want %d", n, issuerRequests)
	}
	if n := len(h.gateway.requestsSeen()); n != 1 {
		t.Fatalf("management API calls after repeats = %d, want 1", n)
	}
}

func TestDifferentTokenForSameMappingReusesCachedVirtualKey(t *testing.T) {
	h := newHarness(t)
	if resp := h.callWithToken(h.token()); resp != nil {
		t.Fatalf("first response = %+v, want nil", resp)
	}

	// A different jti keeps the second token distinct despite the same claims.
	req := newRequest(map[string]string{"Authorization": "Bearer " + h.token(func(c *tokenClaims) { c.ID = "second-token" })})
	if resp := h.call(req); resp != nil {
		t.Fatalf("second response = %+v, want nil", resp)
	}
	if got := req.Headers["x-bf-vk"]; got != teamA.value {
		t.Fatalf("x-bf-vk = %q, want %q", got, teamA.value)
	}
	if n := len(h.gateway.requestsSeen()); n != 1 {
		t.Fatalf("management API calls = %d, want 1", n)
	}
}

// swapOnce warms the Virtual Key cache with a first request and returns the
// token plus the request after its pre-auth hook ran.
func (h *harness) swapOnce() (string, *schemas.HTTPRequest) {
	h.t.Helper()
	token := h.token()
	req := newRequest(map[string]string{"Authorization": "Bearer " + token})
	if resp := h.call(req); resp != nil {
		h.t.Fatalf("first response = %+v, want nil", resp)
	}
	if got := req.Headers["x-bf-vk"]; got != teamA.value {
		h.t.Fatalf("first x-bf-vk = %q, want %q", got, teamA.value)
	}
	return token, req
}

// wantForbidden asserts the second request was rejected with the Plugin's
// generic message and the given logged reason.
func (h *harness) wantForbidden(token, reason string) {
	h.t.Helper()
	resp := h.callWithToken(token)
	if resp == nil {
		h.t.Fatal("response = nil, want 403")
	}
	if resp.StatusCode != http.StatusForbidden {
		h.t.Fatalf("status = %d, want 403", resp.StatusCode)
	}
	if got := decodeErrorBody(h.t, resp).Error.Message; got != "no active Virtual Key is mapped to this Pocket ID user and client" {
		h.t.Fatalf("message = %q", got)
	}
	if reasons := h.rejectionReasons(); !slices.Equal(reasons, []string{reason}) {
		h.t.Fatalf("logged reasons = %v, want [%s]", reasons, reason)
	}
}

func TestDeletedVirtualKeyIsRefetchedAfterTheResponseSignal(t *testing.T) {
	h := newHarness(t)
	token, swapped := h.swapOnce()

	h.gateway.remove(teamA.name)
	h.respond(swapped, http.StatusUnauthorized)

	h.wantForbidden(token, "virtual key not found")
	if n := len(h.gateway.requestsSeen()); n != 2 {
		t.Fatalf("management API calls = %d, want 2", n)
	}
}

func TestDeactivatedVirtualKeyIsRefetchedAfterTheResponseSignal(t *testing.T) {
	h := newHarness(t)
	token, swapped := h.swapOnce()

	h.gateway.deactivate(teamA.name)
	h.respond(swapped, http.StatusForbidden)

	h.wantForbidden(token, "virtual key inactive")
	if n := len(h.gateway.requestsSeen()); n != 2 {
		t.Fatalf("management API calls = %d, want 2", n)
	}
}

func TestResponseWithoutASignalKeepsTheCachedVirtualKey(t *testing.T) {
	h := newHarness(t)
	token, swapped := h.swapOnce()

	for _, status := range []int{http.StatusOK, http.StatusTooManyRequests, http.StatusInternalServerError} {
		h.respond(swapped, status)
	}

	req := newRequest(map[string]string{"Authorization": "Bearer " + token})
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

func TestVirtualKeyThatComesBackIsPickedUp(t *testing.T) {
	h := newHarness(t)
	token, swapped := h.swapOnce()

	h.gateway.remove(teamA.name)
	h.respond(swapped, http.StatusUnauthorized)
	h.gateway.add(teamA)

	req := newRequest(map[string]string{"Authorization": "Bearer " + token})
	if resp := h.call(req); resp != nil {
		t.Fatalf("response = %+v, want nil", resp)
	}
	if got := req.Headers["x-bf-vk"]; got != teamA.value {
		t.Fatalf("x-bf-vk = %q, want %q", got, teamA.value)
	}
	if n := len(h.gateway.requestsSeen()); n != 2 {
		t.Fatalf("management API calls = %d, want 2", n)
	}
}

func TestStatusSignalsAreThrottledWhileTheValueStaysValid(t *testing.T) {
	h := newHarness(t)
	token, swapped := h.swapOnce()

	// Bifrost refused the value even though the management API still returns
	// it, as a blocked model or a passthrough Upstream's own 401/403 would.
	h.respond(swapped, http.StatusForbidden)
	req := newRequest(map[string]string{"Authorization": "Bearer " + token})
	if resp := h.call(req); resp != nil {
		t.Fatalf("response = %+v, want nil", resp)
	}
	if got := req.Headers["x-bf-vk"]; got != teamA.value {
		t.Fatalf("x-bf-vk = %q, want %q", got, teamA.value)
	}
	if n := len(h.gateway.requestsSeen()); n != 2 {
		t.Fatalf("management API calls = %d, want one recheck", n)
	}

	// The same refusal again must not cost another lookup.
	h.respond(req, http.StatusForbidden)
	req = newRequest(map[string]string{"Authorization": "Bearer " + token})
	if resp := h.call(req); resp != nil {
		t.Fatalf("response = %+v, want nil", resp)
	}
	if got := req.Headers["x-bf-vk"]; got != teamA.value {
		t.Fatalf("x-bf-vk = %q, want %q", got, teamA.value)
	}
	if n := len(h.gateway.requestsSeen()); n != 2 {
		t.Fatalf("management API calls = %d, want the recheck throttled", n)
	}
}

func TestSignalAfterAJustifiedRefusalIsNotThrottled(t *testing.T) {
	h := newHarness(t)
	token, swapped := h.swapOnce()
	wantStatus := func(want int) {
		t.Helper()
		resp := h.callWithToken(token)
		switch {
		case want == 0 && resp != nil:
			t.Fatalf("response = %+v, want nil", resp)
		case want != 0 && (resp == nil || resp.StatusCode != want):
			t.Fatalf("response = %+v, want %d", resp, want)
		}
	}

	h.gateway.deactivate(teamA.name)
	h.respond(swapped, http.StatusForbidden)
	wantStatus(http.StatusForbidden)

	h.gateway.remove(teamA.name)
	h.gateway.add(teamA)
	wantStatus(0)

	h.gateway.remove(teamA.name)
	h.respond(swapped, http.StatusUnauthorized)
	wantStatus(http.StatusForbidden)

	if reasons := h.rejectionReasons(); !slices.Equal(reasons, []string{"virtual key inactive", "virtual key not found"}) {
		t.Fatalf("logged reasons = %v", reasons)
	}
	if n := len(h.gateway.requestsSeen()); n != 4 {
		t.Fatalf("management API calls = %d, want 4", n)
	}
}

func TestCancelledLookupDoesNotWaitForTheManagementAPI(t *testing.T) {
	h := newHarness(t)
	release := h.gateway.stall(t)

	firstToken := h.token(func(c *tokenClaims) { c.Subject = "user-2"; c.ID = "lookup-first" })
	firstReq := newRequest(map[string]string{"Authorization": "Bearer " + firstToken})
	first := make(chan *schemas.HTTPResponse, 1)
	go func() {
		resp, _ := h.plugin.HTTPTransportPreAuthHook(testutil.NewContext(), firstReq)
		first <- resp
	}()
	waitFor(t, "the first lookup to reach the management API", func() bool {
		return len(h.gateway.requestsSeen()) == 1
	})

	// A client that gave up must not hold a lock the first request owns.
	ctx, cancel := schemas.NewBifrostContextWithCancel(context.Background())
	cancel()
	secondReq := newRequest(map[string]string{"Authorization": "Bearer " + h.token(func(c *tokenClaims) { c.Subject = "user-2"; c.ID = "lookup-second" })})
	second := make(chan *schemas.HTTPResponse, 1)
	go func() {
		resp, _ := h.plugin.HTTPTransportPreAuthHook(ctx, secondReq)
		second <- resp
	}()
	select {
	case resp := <-second:
		if resp == nil || resp.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("cancelled lookup response = %+v, want 503", resp)
		}
	case <-time.After(2 * time.Second):
		release()
		t.Fatal("cancelled lookup waited for the management API")
	}

	release()
	if resp := <-first; resp != nil {
		t.Fatalf("first lookup response = %+v, want nil", resp)
	}
	if got := firstReq.Headers["x-bf-vk"]; got != teamB.value {
		t.Fatalf("first lookup x-bf-vk = %q, want %q", got, teamB.value)
	}
	if n := len(h.gateway.requestsSeen()); n != 1 {
		t.Fatalf("management API calls = %d, want the waiter to share the stalled lookup", n)
	}
}

func TestManagementAPIOutageWithAColdCacheIsUnavailable(t *testing.T) {
	h := newHarness(t)
	token := h.token()
	h.gateway.close()

	resp := h.callWithToken(token)
	if resp == nil {
		t.Fatal("response = nil, want 503")
	}
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503", resp.StatusCode)
	}
	assertLogsKeepSecrets(t, h, token)
	lines := h.logLines()
	if len(lines) != 1 {
		t.Fatalf("log lines = %d (%v), want 1", len(lines), lines)
	}
	if lines[0]["level"] != "ERROR" {
		t.Fatalf("level = %v, want ERROR", lines[0]["level"])
	}
	if reason, _ := lines[0]["reason"].(string); !strings.Contains(reason, "virtual key lookup unavailable") {
		t.Fatalf("logged reason = %q, want it to contain the lookup failure", reason)
	}
}

func TestManagementAPIOutageLeavesACachedVirtualKeyUsable(t *testing.T) {
	h := newHarness(t)
	token, _ := h.swapOnce()
	h.gateway.close()

	req := newRequest(map[string]string{"Authorization": "Bearer " + token})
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

func TestVirtualKeyLookupPagesPastSubstringMatches(t *testing.T) {
	keys := make([]managedKey, 0, 151)
	for i := 0; i < 150; i++ {
		name := fmt.Sprintf("team-a-%d", i)
		keys = append(keys, managedKey{name: name, value: "sk-bf-" + name})
	}
	keys = append(keys, teamA)
	h := newHarness(t, func(c *harnessConfig) { c.virtualKeys = keys })

	req := newRequest(map[string]string{"Authorization": "Bearer " + h.token()})
	if resp := h.call(req); resp != nil {
		t.Fatalf("response = %+v, want nil", resp)
	}
	if got := req.Headers["x-bf-vk"]; got != teamA.value {
		t.Fatalf("x-bf-vk = %q, want %q", got, teamA.value)
	}

	seen := h.gateway.requestsSeen()
	if len(seen) != 2 {
		t.Fatalf("management API calls = %v, want two pages", seen)
	}
	for i, wantOffset := range []string{"0", "100"} {
		if seen[i].search != teamA.name || seen[i].limit != "100" || seen[i].offset != wantOffset {
			t.Fatalf("page %d request = %+v, want search %q limit 100 offset %s", i+1, seen[i], teamA.name, wantOffset)
		}
	}
}

func TestResponseHookIgnoresRequestsThePluginDidNotSwap(t *testing.T) {
	h := newHarness(t)
	token, _ := h.swapOnce()

	h.respond(newRequest(map[string]string{"X-Bf-Vk": "sk-bf-pasted"}), http.StatusUnauthorized)
	h.respond(newRequest(nil), http.StatusUnauthorized)

	req := newRequest(map[string]string{"Authorization": "Bearer " + token})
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

func TestResponseHookToleratesMissingInputs(t *testing.T) {
	h := newHarness(t)
	for _, test := range []struct {
		name string
		req  *schemas.HTTPRequest
		resp *schemas.HTTPResponseMetadata
	}{
		{name: "neither request nor response"},
		{name: "no request", resp: &schemas.HTTPResponseMetadata{StatusCode: http.StatusUnauthorized}},
		{name: "no response", req: newRequest(nil)},
	} {
		t.Run(test.name, func(t *testing.T) {
			if err := h.plugin.HTTPTransportResponseHeadersHook(testutil.NewContext(), test.req, test.resp); err != nil {
				t.Fatalf("response hook returned error: %v", err)
			}
		})
	}
}

// resolvedNameContext is the context Bifrost hands the post hook: the request's
// x-bf-vk value plus the name governance resolved it to.
func resolvedNameContext(value, name string) *schemas.BifrostContext {
	ctx := testutil.NewContext()
	ctx.SetValue(schemas.BifrostContextKeyVirtualKey, value)
	ctx.SetValue(schemas.BifrostContextKeyGovernanceVirtualKeyName, name)
	return ctx
}

func TestRenamedVirtualKeyIsRefetchedAfterThePostHook(t *testing.T) {
	h := newHarness(t)
	token, _ := h.swapOnce()

	h.gateway.rename(teamA.name, "team-a-renamed")

	resp, bifrostErr, err := h.plugin.PostLLMHook(resolvedNameContext(teamA.value, "team-a-renamed"), nil, nil)
	if err != nil || resp != nil || bifrostErr != nil {
		t.Fatalf("PostLLMHook = (%v, %v, %v), want the inputs unchanged", resp, bifrostErr, err)
	}

	h.wantForbidden(token, "virtual key not found")
	if n := len(h.gateway.requestsSeen()); n != 2 {
		t.Fatalf("management API calls = %d, want 2", n)
	}
}

func TestPostHookKeepsTheCacheWithoutARename(t *testing.T) {
	tests := []struct {
		name string
		ctx  func() *schemas.BifrostContext
	}{
		{name: "nil context", ctx: func() *schemas.BifrostContext { return nil }},
		{name: "no context values", ctx: testutil.NewContext},
		{name: "same name", ctx: func() *schemas.BifrostContext {
			return resolvedNameContext(teamA.value, teamA.name)
		}},
		{name: "value not cached", ctx: func() *schemas.BifrostContext {
			return resolvedNameContext("sk-bf-pasted", "someone-else")
		}},
		{name: "missing resolved name", ctx: func() *schemas.BifrostContext {
			ctx := testutil.NewContext()
			ctx.SetValue(schemas.BifrostContextKeyVirtualKey, teamA.value)
			return ctx
		}},
		{name: "missing value", ctx: func() *schemas.BifrostContext {
			ctx := testutil.NewContext()
			ctx.SetValue(schemas.BifrostContextKeyGovernanceVirtualKeyName, "team-a-renamed")
			return ctx
		}},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			h := newHarness(t)
			token, _ := h.swapOnce()

			wantResp := &schemas.BifrostResponse{}
			wantErr := &schemas.BifrostError{}
			resp, bifrostErr, err := h.plugin.PostLLMHook(test.ctx(), wantResp, wantErr)
			if err != nil {
				t.Fatalf("PostLLMHook returned error: %v", err)
			}
			if resp != wantResp || bifrostErr != wantErr {
				t.Fatalf("PostLLMHook inputs changed: (%p, %p), want (%p, %p)", resp, bifrostErr, wantResp, wantErr)
			}

			req := newRequest(map[string]string{"Authorization": "Bearer " + token})
			if resp := h.call(req); resp != nil {
				t.Fatalf("response = %+v, want nil", resp)
			}
			if got := req.Headers["x-bf-vk"]; got != teamA.value {
				t.Fatalf("x-bf-vk = %q, want %q", got, teamA.value)
			}
			if n := len(h.gateway.requestsSeen()); n != 1 {
				t.Fatalf("management API calls = %d, want the cache kept", n)
			}
		})
	}
}

func TestCachedTokenStopsWorkingWhenItExpires(t *testing.T) {
	h := newHarness(t)
	token := h.token(expiredAt(time.Now().Add(-28 * time.Second)))

	if resp := h.callWithToken(token); resp != nil {
		t.Fatalf("first response = %+v, want nil", resp)
	}

	time.Sleep(2100 * time.Millisecond)

	resp := h.callWithToken(token)
	if resp == nil {
		t.Fatal("second response = nil, want 401")
	}
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", resp.StatusCode)
	}
	if got := decodeErrorBody(t, resp).Error.Message; got != "invalid Pocket ID token: token expired" {
		t.Fatalf("message = %q, want token expired", got)
	}
}

func TestNewTokenWithCachedKeyMakesNoIssuerRequest(t *testing.T) {
	h := newHarness(t)
	if resp := h.callWithToken(h.token()); resp != nil {
		t.Fatalf("first response = %+v, want nil", resp)
	}
	before := h.issuer.requestsSeen()

	req := newRequest(map[string]string{"Authorization": "Bearer " + h.token(func(c *tokenClaims) { c.Subject = "user-2" })})
	if resp := h.call(req); resp != nil {
		t.Fatalf("second response = %+v, want nil", resp)
	}
	if got := req.Headers["x-bf-vk"]; got != teamB.value {
		t.Fatalf("x-bf-vk = %q, want %q", got, teamB.value)
	}
	if after := h.issuer.requestsSeen(); after != before {
		t.Fatalf("issuer requests = %d, want %d", after, before)
	}
}

func TestUnknownKidRefetchesOncePerInterval(t *testing.T) {
	h := newHarness(t)
	if resp := h.callWithToken(h.token()); resp != nil {
		t.Fatalf("first response = %+v, want nil", resp)
	}
	if n := h.issuer.jwksRequestsSeen(); n != 1 {
		t.Fatalf("JWKS requests = %d, want 1", n)
	}

	unknownKid := func(kid string) *schemas.HTTPResponse {
		token := h.sign(jwt.SigningMethodRS256, keys().primary, kid, h.defaultMapClaims())
		return h.callWithToken(token)
	}

	resp := unknownKid("key-unknown-1")
	if resp == nil || resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("response = %+v, want 401", resp)
	}
	if got := decodeErrorBody(t, resp).Error.Message; got != "invalid Pocket ID token: unknown signing key" {
		t.Fatalf("message = %q, want unknown signing key", got)
	}
	if n := h.issuer.jwksRequestsSeen(); n != 2 {
		t.Fatalf("JWKS requests = %d, want 2 after one refetch", n)
	}

	for _, kid := range []string{"key-unknown-2", "key-unknown-3", "key-unknown-4", "key-unknown-5", "key-unknown-6"} {
		resp := unknownKid(kid)
		if resp == nil || resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("%s response = %+v, want 401", kid, resp)
		}
		if got := decodeErrorBody(t, resp).Error.Message; got != "invalid Pocket ID token: unknown signing key" {
			t.Fatalf("%s message = %q, want unknown signing key", kid, got)
		}
	}
	if n := h.issuer.jwksRequestsSeen(); n != 2 {
		t.Fatalf("JWKS requests after burst = %d, want 2", n)
	}
}

func TestRotatedSigningKeyIsFetched(t *testing.T) {
	h := newHarness(t)
	if resp := h.callWithToken(h.token()); resp != nil {
		t.Fatalf("first response = %+v, want nil", resp)
	}
	if n := h.issuer.jwksRequestsSeen(); n != 1 {
		t.Fatalf("JWKS requests = %d, want 1", n)
	}

	h.issuer.publish("key-3", &keys().other.PublicKey)

	token := h.sign(jwt.SigningMethodRS256, keys().other, "key-3", h.defaultMapClaims())
	req := newRequest(map[string]string{"Authorization": "Bearer " + token})
	if resp := h.call(req); resp != nil {
		t.Fatalf("rotated response = %+v, want nil", resp)
	}
	if got := req.Headers["x-bf-vk"]; got != teamA.value {
		t.Fatalf("x-bf-vk = %q, want %q", got, teamA.value)
	}
	if n := h.issuer.jwksRequestsSeen(); n != 2 {
		t.Fatalf("JWKS requests = %d, want 2 after rotation", n)
	}
}

func TestSigningKeysAreRefetchedOnceTheyAreAnHourOld(t *testing.T) {
	h := newHarness(t)
	advance := h.keyClock(time.Now())

	if resp := h.callWithToken(h.token(func(c *tokenClaims) { c.ID = "warm" })); resp != nil {
		t.Fatalf("warm response = %+v, want nil", resp)
	}
	if n := h.issuer.jwksRequestsSeen(); n != 1 {
		t.Fatalf("JWKS requests = %d, want 1", n)
	}

	// Each token needs a distinct jti, or the checked-token cache answers
	// without touching the key source.
	advance(time.Hour - time.Second)
	req := newRequest(map[string]string{"Authorization": "Bearer " + h.token(func(c *tokenClaims) { c.ID = "just-before-the-hour" })})
	if resp := h.call(req); resp != nil {
		t.Fatalf("response just before the hour = %+v, want nil", resp)
	}
	if got := req.Headers["x-bf-vk"]; got != teamA.value {
		t.Fatalf("x-bf-vk = %q, want %q", got, teamA.value)
	}
	if n := h.issuer.jwksRequestsSeen(); n != 1 {
		t.Fatalf("JWKS requests = %d, want the cached keys to keep serving just before the hour", n)
	}

	advance(time.Second)
	req = newRequest(map[string]string{"Authorization": "Bearer " + h.token(func(c *tokenClaims) { c.ID = "at-the-hour" })})
	if resp := h.call(req); resp != nil {
		t.Fatalf("response at the hour = %+v, want nil", resp)
	}
	if got := req.Headers["x-bf-vk"]; got != teamA.value {
		t.Fatalf("x-bf-vk = %q, want %q", got, teamA.value)
	}
	if n := h.issuer.jwksRequestsSeen(); n != 2 {
		t.Fatalf("JWKS requests = %d, want exactly one refetch at the hour", n)
	}

	// The refetch reset the keys' age, so the next token fetches nothing.
	req = newRequest(map[string]string{"Authorization": "Bearer " + h.token(func(c *tokenClaims) { c.ID = "after-the-refetch" })})
	if resp := h.call(req); resp != nil {
		t.Fatalf("response after the refetch = %+v, want nil", resp)
	}
	if got := req.Headers["x-bf-vk"]; got != teamA.value {
		t.Fatalf("x-bf-vk = %q, want %q", got, teamA.value)
	}
	if n := h.issuer.jwksRequestsSeen(); n != 2 {
		t.Fatalf("JWKS requests = %d, want no refetch after the age was reset", n)
	}
}

func TestHourlyRefetchPicksUpARotatedKeySet(t *testing.T) {
	h := newHarness(t)
	advance := h.keyClock(time.Now())

	if resp := h.callWithToken(h.token(func(c *tokenClaims) { c.ID = "before-rotation" })); resp != nil {
		t.Fatalf("warm response = %+v, want nil", resp)
	}
	if n := h.issuer.jwksRequestsSeen(); n != 1 {
		t.Fatalf("JWKS requests = %d, want 1", n)
	}

	h.issuer.unpublish("key-1")
	h.issuer.publish("key-3", &keys().other.PublicKey)
	advance(time.Hour)

	oldClaims := h.defaultMapClaims()
	oldClaims["jti"] = "signed-with-the-old-key"
	resp := h.callWithToken(h.sign(jwt.SigningMethodRS256, keys().primary, "key-1", oldClaims))
	if resp == nil || resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("old kid response = %+v, want 401", resp)
	}
	if got := decodeErrorBody(t, resp).Error.Message; got != "invalid Pocket ID token: unknown signing key" {
		t.Fatalf("old kid message = %q, want unknown signing key", got)
	}
	if n := h.issuer.jwksRequestsSeen(); n != 2 {
		t.Fatalf("JWKS requests = %d, want the hourly refetch", n)
	}

	newClaims := h.defaultMapClaims()
	newClaims["jti"] = "signed-with-the-new-key"
	req := newRequest(map[string]string{"Authorization": "Bearer " + h.sign(jwt.SigningMethodRS256, keys().other, "key-3", newClaims)})
	if resp := h.call(req); resp != nil {
		t.Fatalf("new kid response = %+v, want nil", resp)
	}
	if got := req.Headers["x-bf-vk"]; got != teamA.value {
		t.Fatalf("x-bf-vk = %q, want %q", got, teamA.value)
	}
	if n := h.issuer.jwksRequestsSeen(); n != 2 {
		t.Fatalf("JWKS requests = %d, want no further fetch for the new kid", n)
	}
}

func TestHourlyRefetchFailureKeepsCachedKeysServing(t *testing.T) {
	h := newHarness(t)
	advance := h.keyClock(time.Now())

	if resp := h.callWithToken(h.token(func(c *tokenClaims) { c.ID = "warm" })); resp != nil {
		t.Fatalf("warm response = %+v, want nil", resp)
	}
	if n := h.issuer.jwksRequestsSeen(); n != 1 {
		t.Fatalf("JWKS requests = %d, want 1", n)
	}

	h.issuer.close()
	advance(time.Hour)

	req := newRequest(map[string]string{"Authorization": "Bearer " + h.token(func(c *tokenClaims) { c.ID = "stale-key-during-outage" })})
	if resp := h.call(req); resp != nil {
		t.Fatalf("cached-key response = %+v, want the stale key to keep serving", resp)
	}
	if got := req.Headers["x-bf-vk"]; got != teamA.value {
		t.Fatalf("x-bf-vk = %q, want %q", got, teamA.value)
	}

	// An unknown kid during the outage is the issuer's failure, not a 401.
	resp := h.callWithToken(h.sign(jwt.SigningMethodRS256, keys().primary, "key-unknown", h.defaultMapClaims()))
	if resp == nil || resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("unknown kid response = %+v, want 503", resp)
	}
	reasons := h.rejectionReasons()
	if len(reasons) != 1 || !strings.Contains(reasons[0], "issuer unavailable") {
		t.Fatalf("logged reasons = %v, want the issuer failure", reasons)
	}
}

func TestCachedKeysSurviveIssuerOutage(t *testing.T) {
	h := newHarness(t)
	token := h.token()
	if resp := h.callWithToken(token); resp != nil {
		t.Fatalf("first response = %+v, want nil", resp)
	}
	before := h.issuer.requestsSeen()
	h.issuer.close()

	if resp := h.callWithToken(token); resp != nil {
		t.Fatalf("same token response = %+v, want nil", resp)
	}

	req := newRequest(map[string]string{"Authorization": "Bearer " + h.token(func(c *tokenClaims) { c.Subject = "user-2" })})
	if resp := h.call(req); resp != nil {
		t.Fatalf("new key-1 token response = %+v, want nil", resp)
	}
	if got := req.Headers["x-bf-vk"]; got != teamB.value {
		t.Fatalf("key-1 x-bf-vk = %q, want %q", got, teamB.value)
	}

	req = newRequest(map[string]string{"Authorization": "Bearer " + h.sign(jwt.SigningMethodRS256, keys().other, "key-2", h.defaultMapClaims())})
	if resp := h.call(req); resp != nil {
		t.Fatalf("key-2 token response = %+v, want nil", resp)
	}
	if got := req.Headers["x-bf-vk"]; got != teamA.value {
		t.Fatalf("key-2 x-bf-vk = %q, want %q", got, teamA.value)
	}

	if after := h.issuer.requestsSeen(); after != before {
		t.Fatalf("issuer requests = %d, want %d", after, before)
	}
}

func TestIssuerFailureIsNotRetriedWithinInterval(t *testing.T) {
	h := newHarness(t)
	h.issuer.mu.Lock()
	h.issuer.discoveryStatus = http.StatusBadGateway
	h.issuer.mu.Unlock()

	token := h.token()
	resp := h.callWithToken(token)
	if resp == nil || resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("response = %+v, want 503", resp)
	}
	attempts := h.issuer.requestsSeen()
	if attempts != 1 {
		t.Fatalf("issuer requests = %d, want 1", attempts)
	}

	resp = h.callWithToken(token)
	if resp == nil || resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("second response = %+v, want 503", resp)
	}
	if n := h.issuer.requestsSeen(); n != attempts {
		t.Fatalf("issuer requests = %d, want %d without a retry", n, attempts)
	}
}

func TestStalledRefetchDoesNotBlockCachedKeys(t *testing.T) {
	h := newHarness(t)
	if resp := h.callWithToken(h.token()); resp != nil {
		t.Fatalf("warm response = %+v, want nil", resp)
	}
	if n := h.issuer.jwksRequestsSeen(); n != 1 {
		t.Fatalf("JWKS requests = %d, want 1", n)
	}

	release := h.issuer.stallJWKS(t)
	unknownToken := h.sign(jwt.SigningMethodRS256, keys().primary, "key-unknown", h.defaultMapClaims())
	refetch := make(chan *schemas.HTTPResponse, 1)
	go func() {
		req := newRequest(map[string]string{"Authorization": "Bearer " + unknownToken})
		resp, _ := h.plugin.HTTPTransportPreAuthHook(testutil.NewContext(), req)
		refetch <- resp
	}()
	waitFor(t, "the refetch to reach the issuer", func() bool {
		return h.issuer.jwksRequestsSeen() == 2
	})

	// A new token whose kid is already cached must not wait for the refetch.
	knownReq := newRequest(map[string]string{"Authorization": "Bearer " + h.token(func(c *tokenClaims) { c.ID = "while-stalled" })})
	known := make(chan *schemas.HTTPResponse, 1)
	go func() {
		resp, _ := h.plugin.HTTPTransportPreAuthHook(testutil.NewContext(), knownReq)
		known <- resp
	}()
	select {
	case resp := <-known:
		if resp != nil {
			t.Fatalf("known-kid response = %+v, want nil", resp)
		}
	case <-time.After(2 * time.Second):
		release()
		t.Fatal("a token with a cached kid waited for the stalled refetch")
	}
	if got := knownReq.Headers["x-bf-vk"]; got != teamA.value {
		t.Fatalf("known-kid x-bf-vk = %q, want %q", got, teamA.value)
	}

	release()
	select {
	case resp := <-refetch:
		if resp == nil || resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("unknown kid response = %+v, want 401", resp)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the refetch did not finish after release")
	}
}

func TestUnknownKidAfterAFailedFetchIsUnavailable(t *testing.T) {
	h := newHarness(t)
	if resp := h.callWithToken(h.token()); resp != nil {
		t.Fatalf("warm response = %+v, want nil", resp)
	}
	h.issuer.mu.Lock()
	h.issuer.jwksStatus = http.StatusInternalServerError
	h.issuer.mu.Unlock()

	for _, kid := range []string{"key-unknown-1", "key-unknown-2"} {
		resp := h.callWithToken(h.sign(jwt.SigningMethodRS256, keys().primary, kid, h.defaultMapClaims()))
		if resp == nil || resp.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("%s response = %+v, want 503 while the issuer is down", kid, resp)
		}
	}
	if n := h.issuer.jwksRequestsSeen(); n != 2 {
		t.Fatalf("JWKS requests = %d, want only the first refetch", n)
	}
	reasons := h.rejectionReasons()
	if len(reasons) != 2 {
		t.Fatalf("logged reasons = %v, want two rejections", reasons)
	}
	for _, reason := range reasons {
		if !strings.Contains(reason, "issuer unavailable") {
			t.Fatalf("logged reason = %q, want the issuer failure", reason)
		}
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
