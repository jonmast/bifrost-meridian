// Package pocketid verifies Pocket ID access tokens presented to the Gateway
// and swaps them for the Virtual Key mapped to the signed-in user and client.
package pocketid

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/maximhq/bifrost/core/schemas"
)

const Name = "pocket-id"

const (
	virtualKeyHeader    = "x-bf-vk"
	authorizationHeader = "authorization"
	apiKeyHeader        = "x-api-key"
	machineHeader       = "x-bifrost-machine"
	setupTokenHeader    = "X-Bifrost-Setup-Token"
	virtualKeyPrefix    = "sk-bf-"
)

// defaultMaxMachines caps the Virtual Keys auto-creation makes for one user
// and client when the config doesn't set max_machines.
const defaultMaxMachines = 20

// parserLeeway is both the parser's clock-skew allowance and the token cache's
// expiry grace, so a cached token is never accepted longer than the parser
// would accept it.
const parserLeeway = 30 * time.Second

// Plugin holds the validated configuration, the resolution components and the
// checked-token cache. Token checks, usernames and Virtual Key lookups are
// cached, so repeat requests make no calls to Pocket ID or the management API;
// the response and post hooks drop a cached Virtual Key value when Bifrost
// could not use it or resolved it under another name.
type Plugin struct {
	parser        *jwt.Parser
	mappings      map[mappingKey]mapping
	clients       map[string]struct{}
	autoCreate    *autoCreate
	signingKeys   *keySource
	usernames     *usernameSource
	virtualKeys   *virtualKeyResolver
	checkedTokens tokenCache
	logger        *slog.Logger
}

// autoCreate is the validated auto_create config: which clients get a Virtual
// Key created on first use, under what name, and from which template.
type autoCreate struct {
	template    string
	apps        map[string]string
	maxMachines int
}

// New builds a Plugin from the config Bifrost passes to Init.
func New(config any, getenv func(string) string, logs io.Writer) (*Plugin, error) {
	cfg, err := decodeConfig(config)
	if err != nil {
		return nil, fmt.Errorf("pocket-id config: %w", err)
	}
	settings, err := cfg.validate(getenv)
	if err != nil {
		return nil, fmt.Errorf("pocket-id config: %w", err)
	}
	logger := slog.New(slog.NewJSONHandler(logs, nil))
	return &Plugin{
		parser: jwt.NewParser(
			jwt.WithValidMethods([]string{"RS256"}),
			jwt.WithIssuer(settings.issuer),
			jwt.WithAudience(settings.audience),
			jwt.WithLeeway(parserLeeway),
			jwt.WithExpirationRequired(),
		),
		mappings:    settings.mappings,
		clients:     settings.clients,
		autoCreate:  settings.autoCreate,
		signingKeys: &keySource{issuer: settings.issuer, client: &httpClient},
		usernames:   &usernameSource{issuer: settings.issuer, client: &httpClient},
		virtualKeys: &virtualKeyResolver{gatewayURL: settings.gatewayURL, setupToken: settings.setupToken, client: &httpClient, logger: logger},
		logger:      logger,
	}, nil
}

// HTTPTransportPreAuthHook inspects the request for a Pocket ID access token,
// verifies it, and swaps it for the Virtual Key mapped to its subject and
// client. Requests without one pass through untouched.
func (p *Plugin) HTTPTransportPreAuthHook(ctx *schemas.BifrostContext, req *schemas.HTTPRequest) (*schemas.HTTPResponse, error) {
	if req == nil {
		return nil, nil
	}

	found := findToken(req.Headers)
	if found.conflict {
		return p.rejection(http.StatusUnauthorized, "conflicting tokens", idClaims{}, ""), nil
	}
	if found.token == "" {
		return nil, nil
	}

	requestCtx := context.Background()
	if ctx != nil {
		requestCtx = ctx
	}

	now := time.Now()
	var claims idClaims
	if cached, ok := p.checkedTokens.get(found.token, now); ok {
		claims.Subject = cached.subject
		claims.ClientID = cached.clientID
	} else {
		var keyErr error
		token, err := p.parser.ParseWithClaims(found.token, &claims, func(token *jwt.Token) (any, error) {
			keys, err := p.signingKeys.verificationKeys(requestCtx, token)
			if err != nil {
				keyErr = err
			}
			return keys, err
		})
		if keyErr != nil {
			if errors.Is(keyErr, errIssuerUnavailable) {
				return p.rejection(http.StatusServiceUnavailable, keyErr.Error(), claims, ""), nil
			}
			return p.rejection(http.StatusUnauthorized, "unknown signing key", claims, ""), nil
		}
		if err != nil {
			return p.rejection(http.StatusUnauthorized, rejectionReason(err, token), claims, ""), nil
		}
		p.checkedTokens.put(found.token, checkedToken{
			subject:    claims.Subject,
			clientID:   claims.ClientID,
			validUntil: claims.ExpiresAt.Time.Add(parserLeeway),
		}, now)
	}

	switch {
	case claims.Subject == "":
		return p.rejection(http.StatusUnauthorized, "token has no subject", claims, ""), nil
	case claims.ClientID == "":
		return p.rejection(http.StatusUnauthorized, "token has no client_id", claims, ""), nil
	}
	if _, allowed := p.clients[claims.ClientID]; !allowed {
		return p.rejection(http.StatusUnauthorized, "client not allowed", claims, ""), nil
	}

	// A mapping wins over auto-creation, so a mapped user keeps one key on
	// every machine.
	var name, prefix string
	if m, mapped := p.mappings[mappingKey{subject: claims.Subject, clientID: claims.ClientID}]; mapped {
		name = m.VirtualKey
	} else if app, auto := p.autoCreate.app(claims.ClientID); auto {
		machine, ok := machineName(req.Headers)
		if !ok {
			return p.rejection(http.StatusBadRequest, "invalid machine name", claims, ""), nil
		}
		username, err := p.usernames.lookup(requestCtx, claims.Subject, found.token)
		if err != nil {
			return p.rejection(http.StatusServiceUnavailable, err.Error(), claims, ""), nil
		}
		prefix = username + " " + app
		name = prefix
		if machine != "" {
			name += " " + machine
		}
	} else {
		return p.rejection(http.StatusForbidden, "no mapping", claims, ""), nil
	}

	value, err := p.virtualKeys.resolve(requestCtx, name)
	if prefix != "" && errors.Is(err, errVirtualKeyNotFound) {
		value, err = p.virtualKeys.create(requestCtx, newKey{
			name:        name,
			prefix:      prefix,
			template:    p.autoCreate.template,
			maxKeys:     p.autoCreate.maxMachines,
			description: fmt.Sprintf("Created by the pocket-id Plugin for Pocket ID user %s and client %s.", claims.Subject, claims.ClientID),
		})
	}
	if err != nil {
		switch {
		case errors.Is(err, errVirtualKeyNotFound):
			return p.rejection(http.StatusForbidden, "virtual key not found", claims, name), nil
		case errors.Is(err, errVirtualKeyInactive):
			return p.rejection(http.StatusForbidden, "virtual key inactive", claims, name), nil
		case errors.Is(err, errMachineLimit):
			return p.rejection(http.StatusForbidden, "machine limit reached", claims, name), nil
		default:
			return p.rejection(http.StatusServiceUnavailable, err.Error(), claims, name), nil
		}
	}

	if req.Headers == nil {
		req.Headers = make(map[string]string, 2)
	}
	applySwap(req.Headers, value, found.carriers)
	return nil, nil
}

// HTTPTransportResponseHeadersHook drops a cached Virtual Key value when Bifrost
// refused the request carrying it: governance answers 401 for a value it does
// not know (a deleted key) and 403 for an inactive one. req is the request as
// authentication saw it, so its x-bf-vk is the value the swap set. Transport
// hooks can't read values the pre-auth hook put on its context, so the value
// is the only link back. It never changes the response.
func (p *Plugin) HTTPTransportResponseHeadersHook(_ *schemas.BifrostContext, req *schemas.HTTPRequest, resp *schemas.HTTPResponseMetadata) error {
	if req == nil || resp == nil {
		return nil
	}
	if resp.StatusCode != http.StatusUnauthorized && resp.StatusCode != http.StatusForbidden {
		return nil
	}
	for key, value := range req.Headers {
		if strings.EqualFold(key, virtualKeyHeader) && value != "" {
			p.virtualKeys.forget(value)
		}
	}
	return nil
}

// PostLLMHook drops a cached value governance resolved under another name, so a
// renamed Virtual Key is refetched; Bifrost keeps accepting the old value.
func (p *Plugin) PostLLMHook(ctx *schemas.BifrostContext, resp *schemas.BifrostResponse, bifrostErr *schemas.BifrostError) (*schemas.BifrostResponse, *schemas.BifrostError, error) {
	if ctx != nil {
		value, _ := ctx.Value(schemas.BifrostContextKeyVirtualKey).(string)
		name, _ := ctx.Value(schemas.BifrostContextKeyGovernanceVirtualKeyName).(string)
		if value != "" && name != "" {
			p.virtualKeys.forgetRenamed(value, name)
		}
	}
	return resp, bifrostErr, nil
}

// foundToken is the Pocket ID token a request carries, if any, plus the headers holding it.
type foundToken struct {
	token    string
	carriers []string
	conflict bool
}

func findToken(headers map[string]string) foundToken {
	var authToken, apiKeyToken, authHeaderKey, apiKeyHeaderKey string
	for key, value := range headers {
		switch {
		case strings.EqualFold(key, authorizationHeader):
			if candidate, ok := bearerToken(value); ok && isJWT(candidate) {
				authToken, authHeaderKey = candidate, key
			}
		case strings.EqualFold(key, apiKeyHeader):
			if candidate := strings.TrimSpace(value); isJWT(candidate) {
				apiKeyToken, apiKeyHeaderKey = candidate, key
			}
		}
	}

	switch {
	case authToken != "" && apiKeyToken != "":
		if authToken != apiKeyToken {
			return foundToken{conflict: true}
		}
		return foundToken{token: authToken, carriers: []string{authHeaderKey, apiKeyHeaderKey}}
	case authToken != "":
		return foundToken{token: authToken, carriers: []string{authHeaderKey}}
	case apiKeyToken != "":
		return foundToken{token: apiKeyToken, carriers: []string{apiKeyHeaderKey}}
	default:
		return foundToken{}
	}
}

func bearerToken(value string) (string, bool) {
	const prefix = "bearer "
	if len(value) <= len(prefix) || !strings.EqualFold(value[:len(prefix)], prefix) {
		return "", false
	}
	return strings.TrimSpace(value[len(prefix):]), true
}

// app returns the name auto-creation gives clientID's keys, if it covers that
// client.
func (a *autoCreate) app(clientID string) (string, bool) {
	if a == nil {
		return "", false
	}
	name, ok := a.apps[clientID]
	return name, ok
}

// machineName reads the machine the Client Plugin named, lowercased. No header
// or an empty one is no machine; a value that isn't a DNS label is invalid.
func machineName(headers map[string]string) (string, bool) {
	for key, value := range headers {
		if !strings.EqualFold(key, machineHeader) {
			continue
		}
		name := strings.ToLower(strings.TrimSpace(value))
		return name, name == "" || isDNSLabel(name)
	}
	return "", true
}

func isDNSLabel(name string) bool {
	if len(name) > 63 || name[0] == '-' || name[len(name)-1] == '-' {
		return false
	}
	for i := 0; i < len(name); i++ {
		c := name[i]
		if (c < 'a' || c > 'z') && (c < '0' || c > '9') && c != '-' {
			return false
		}
	}
	return true
}

// isJWT recognises the three-segment shape a JWT has. It stays allocation-free:
// it runs on every request that carries credentials.
func isJWT(value string) bool {
	if len(value) >= len(virtualKeyPrefix) && strings.EqualFold(value[:len(virtualKeyPrefix)], virtualKeyPrefix) {
		return false
	}
	if strings.Count(value, ".") != 2 {
		return false
	}
	first := strings.IndexByte(value, '.')
	last := strings.LastIndexByte(value, '.')
	return first > 0 && last > first+1 && last < len(value)-1
}

type idClaims struct {
	jwt.RegisteredClaims
	ClientID string `json:"client_id"`
}

// rejectionReason maps a jwt parser error onto the short reason that reaches the
// client and the log.
func rejectionReason(err error, token *jwt.Token) string {
	if token != nil && (errors.Is(err, jwt.ErrTokenSignatureInvalid) || errors.Is(err, jwt.ErrTokenUnverifiable)) {
		if alg, _ := token.Header["alg"].(string); alg != "" && alg != "RS256" {
			return "signing method not allowed"
		}
	}
	switch {
	case errors.Is(err, jwt.ErrTokenMalformed):
		return "malformed token"
	case errors.Is(err, jwt.ErrTokenSignatureInvalid):
		return "bad signature"
	case errors.Is(err, jwt.ErrTokenUnverifiable):
		return "invalid token"
	case errors.Is(err, jwt.ErrTokenExpired):
		return "token expired"
	case errors.Is(err, jwt.ErrTokenNotValidYet):
		return "token not valid yet"
	case errors.Is(err, jwt.ErrTokenInvalidIssuer):
		return "wrong issuer"
	case errors.Is(err, jwt.ErrTokenInvalidAudience):
		return "wrong audience"
	case errors.Is(err, jwt.ErrTokenRequiredClaimMissing):
		return "token has no expiry"
	default:
		return "invalid token"
	}
}

// applySwap sets x-bf-vk and blanks the headers that carried the token. Bifrost
// writes back only the headers left in the map, so deleting a carrier would
// leave the token on the request.
func applySwap(headers map[string]string, value string, carriers []string) {
	for key := range headers {
		if strings.EqualFold(key, virtualKeyHeader) {
			delete(headers, key)
		}
	}
	headers[virtualKeyHeader] = value
	for _, key := range carriers {
		headers[key] = ""
	}
}

type errorResponse struct {
	Error errorBody `json:"error"`
}

type errorBody struct {
	Type    string `json:"type"`
	Message string `json:"message"`
}

// rejection builds the short-circuit response and logs exactly one line. It
// never logs or echoes the token, a Virtual Key value, or the setup token.
func (p *Plugin) rejection(status int, reason string, claims idClaims, virtualKey string) *schemas.HTTPResponse {
	attrs := []any{"status", status, "reason", reason}
	if claims.Subject != "" {
		attrs = append(attrs, "sub", claims.Subject)
	}
	if claims.ClientID != "" {
		attrs = append(attrs, "client_id", claims.ClientID)
	}
	if virtualKey != "" {
		attrs = append(attrs, "virtual_key", virtualKey)
	}
	if status >= http.StatusInternalServerError {
		p.logger.Error("pocket-id: request rejected", attrs...)
	} else {
		p.logger.Warn("pocket-id: request rejected", attrs...)
	}

	body := errorResponse{Error: errorBody{Type: rejectionType(status), Message: rejectionMessage(status, reason)}}
	encoded, _ := json.Marshal(body)
	headers := map[string]string{"Content-Type": "application/json"}
	if status == http.StatusUnauthorized {
		headers["WWW-Authenticate"] = `Bearer error="invalid_token"`
	}
	return &schemas.HTTPResponse{StatusCode: status, Headers: headers, Body: encoded}
}

func rejectionType(status int) string {
	switch status {
	case http.StatusUnauthorized:
		return "authentication_error"
	case http.StatusForbidden:
		return "permission_error"
	case http.StatusBadRequest:
		return "invalid_request_error"
	default:
		return "api_error"
	}
}

func rejectionMessage(status int, reason string) string {
	switch {
	case status == http.StatusUnauthorized:
		return "invalid Pocket ID token: " + reason
	case status == http.StatusBadRequest:
		return "the " + machineHeader + " header must be a DNS label: lowercase letters, digits and hyphens, at most 63"
	case reason == "machine limit reached":
		return "this Pocket ID user has reached the Gateway's limit of Virtual Keys for this client; delete one for a machine no longer used"
	case status == http.StatusForbidden:
		return "no active Virtual Key is mapped to this Pocket ID user and client"
	default:
		return "Pocket ID sign-in is temporarily unavailable"
	}
}

type pluginConfig struct {
	Issuer     string            `json:"issuer"`
	Audience   string            `json:"audience"`
	GatewayURL string            `json:"gateway_url"`
	Mappings   []mapping         `json:"mappings"`
	AutoCreate *autoCreateConfig `json:"auto_create"`
}

type autoCreateConfig struct {
	Template    string          `json:"template"`
	Clients     []autoCreateApp `json:"clients"`
	MaxMachines *int            `json:"max_machines"`
}

type autoCreateApp struct {
	ClientID string `json:"client_id"`
	Name     string `json:"name"`
}

type mapping struct {
	Subject    string `json:"subject"`
	ClientID   string `json:"client_id"`
	VirtualKey string `json:"virtual_key"`
	Label      string `json:"label"`
}

type mappingKey struct {
	subject  string
	clientID string
}

type settings struct {
	issuer     string
	audience   string
	gatewayURL string
	setupToken string
	mappings   map[mappingKey]mapping
	clients    map[string]struct{}
	autoCreate *autoCreate
}

func decodeConfig(config any) (pluginConfig, error) {
	var data []byte
	switch c := config.(type) {
	case map[string]any:
		encoded, err := json.Marshal(c)
		if err != nil {
			return pluginConfig{}, err
		}
		data = encoded
	case string:
		data = []byte(c)
	default:
		return pluginConfig{}, fmt.Errorf("config must be a JSON object")
	}

	if len(bytes.TrimSpace(data)) == 0 {
		return pluginConfig{}, fmt.Errorf("config must be a JSON object")
	}
	var cfg pluginConfig
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&cfg); err != nil {
		return pluginConfig{}, err
	}
	return cfg, nil
}

func (c pluginConfig) validate(getenv func(string) string) (settings, error) {
	if err := validateEndpoint("issuer", c.Issuer); err != nil {
		return settings{}, err
	}
	if strings.TrimSpace(c.Audience) == "" {
		return settings{}, fmt.Errorf("audience is required")
	}

	gatewayURL := strings.TrimRight(c.GatewayURL, "/")
	if gatewayURL == "" {
		port := strings.TrimSpace(getenv("APP_PORT"))
		if port == "" {
			port = "8080"
		}
		gatewayURL = "http://127.0.0.1:" + port
	}
	if err := validateEndpoint("gateway_url", gatewayURL); err != nil {
		return settings{}, err
	}

	if len(c.Mappings) == 0 && c.AutoCreate == nil {
		return settings{}, fmt.Errorf("at least one mapping or auto_create is required")
	}
	mappings := make(map[mappingKey]mapping, len(c.Mappings))
	clients := make(map[string]struct{}, len(c.Mappings))
	for i, m := range c.Mappings {
		position := i + 1
		switch {
		case strings.TrimSpace(m.Subject) == "":
			return settings{}, fmt.Errorf("mapping %d is missing subject", position)
		case strings.TrimSpace(m.ClientID) == "":
			return settings{}, fmt.Errorf("mapping %d is missing client_id", position)
		case strings.TrimSpace(m.VirtualKey) == "":
			return settings{}, fmt.Errorf("mapping %d is missing virtual_key", position)
		}
		key := mappingKey{subject: m.Subject, clientID: m.ClientID}
		if _, exists := mappings[key]; exists {
			return settings{}, fmt.Errorf("mapping %d duplicates subject %q and client_id %q", position, m.Subject, m.ClientID)
		}
		mappings[key] = m
		clients[m.ClientID] = struct{}{}
	}

	auto, err := c.AutoCreate.validate()
	if err != nil {
		return settings{}, err
	}
	if auto != nil {
		for clientID := range auto.apps {
			clients[clientID] = struct{}{}
		}
	}

	setupToken := strings.TrimSpace(getenv("BIFROST_SETUP_TOKEN"))
	if setupToken == "" {
		return settings{}, fmt.Errorf("BIFROST_SETUP_TOKEN is required")
	}

	return settings{
		issuer:     c.Issuer,
		audience:   c.Audience,
		gatewayURL: gatewayURL,
		setupToken: setupToken,
		mappings:   mappings,
		clients:    clients,
		autoCreate: auto,
	}, nil
}

func (c *autoCreateConfig) validate() (*autoCreate, error) {
	if c == nil {
		return nil, nil
	}
	if strings.TrimSpace(c.Template) == "" {
		return nil, fmt.Errorf("auto_create.template is required")
	}
	if len(c.Clients) == 0 {
		return nil, fmt.Errorf("auto_create needs at least one client")
	}
	apps := make(map[string]string, len(c.Clients))
	for i, app := range c.Clients {
		position := i + 1
		switch {
		case strings.TrimSpace(app.ClientID) == "":
			return nil, fmt.Errorf("auto_create client %d is missing client_id", position)
		case strings.TrimSpace(app.Name) == "":
			return nil, fmt.Errorf("auto_create client %d is missing name", position)
		}
		if _, exists := apps[app.ClientID]; exists {
			return nil, fmt.Errorf("auto_create client %d duplicates client_id %q", position, app.ClientID)
		}
		apps[app.ClientID] = app.Name
	}
	maxMachines := defaultMaxMachines
	if c.MaxMachines != nil {
		if *c.MaxMachines < 1 {
			return nil, fmt.Errorf("auto_create.max_machines must be at least 1")
		}
		maxMachines = *c.MaxMachines
	}
	return &autoCreate{template: c.Template, apps: apps, maxMachines: maxMachines}, nil
}

func validateEndpoint(field, value string) error {
	if value == "" {
		return fmt.Errorf("%s is required", field)
	}
	parsed, err := url.Parse(value)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return fmt.Errorf("%s must be an absolute http or https URL", field)
	}
	return nil
}
