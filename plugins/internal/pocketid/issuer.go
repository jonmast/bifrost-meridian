package pocketid

import (
	"context"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"math/big"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

// errIssuerUnavailable marks a server-side failure fetching or trusting the
// issuer's metadata, which surfaces as 503 rather than a rejected token.
var errIssuerUnavailable = errors.New("issuer unavailable")

const (
	maxResponseBytes = 1 << 20

	// keyRefetchInterval is how long a failed fetch or an unknown-kid refetch
	// keeps later requests from trying the issuer again.
	keyRefetchInterval = 30 * time.Second
)

// httpClient serves both the issuer and the management API. The default
// transport keeps HTTP(S)_PROXY and NO_PROXY working.
var httpClient = http.Client{Timeout: 5 * time.Second}

// keySource caches the issuer's signing keys and the outcome of the last
// fetch that failed or followed an unknown kid.
type keySource struct {
	issuer string
	client *http.Client

	mu          sync.Mutex
	keys        map[string]*rsa.PublicKey
	lastAttempt time.Time
	lastErr     error
}

func (s *keySource) verificationKeys(ctx context.Context, token *jwt.Token) (any, error) {
	kid, _ := token.Header["kid"].(string)

	s.mu.Lock()
	defer s.mu.Unlock()

	if s.keys == nil {
		if !s.lastAttempt.IsZero() && time.Since(s.lastAttempt) < keyRefetchInterval {
			return nil, s.lastErr
		}
		keys, err := s.fetchSigningKeys(ctx)
		if err != nil {
			s.lastAttempt, s.lastErr = time.Now(), err
			return nil, err
		}
		s.keys, s.lastErr = keys, nil
	}

	if kid == "" {
		set := jwt.VerificationKeySet{Keys: make([]jwt.VerificationKey, 0, len(s.keys))}
		for _, key := range s.keys {
			set.Keys = append(set.Keys, key)
		}
		if len(set.Keys) == 0 {
			return nil, fmt.Errorf("%w: the issuer publishes no RSA signing keys", errIssuerUnavailable)
		}
		return set, nil
	}

	key, ok := s.keys[kid]
	if ok {
		return key, nil
	}

	if time.Since(s.lastAttempt) < keyRefetchInterval {
		return nil, fmt.Errorf("unknown signing key %q", kid)
	}
	s.lastAttempt = time.Now()
	keys, err := s.fetchSigningKeys(ctx)
	if err != nil {
		s.lastErr = err
		return nil, err
	}
	s.keys, s.lastErr = keys, nil
	if key, ok := keys[kid]; ok {
		return key, nil
	}
	return nil, fmt.Errorf("unknown signing key %q", kid)
}

type discoveryDocument struct {
	Issuer  string `json:"issuer"`
	JWKSURI string `json:"jwks_uri"`
}

type jwksDocument struct {
	Keys []jsonWebKey `json:"keys"`
}

type jsonWebKey struct {
	Kty string `json:"kty"`
	Use string `json:"use"`
	Kid string `json:"kid"`
	N   string `json:"n"`
	E   string `json:"e"`
}

func (s *keySource) fetchSigningKeys(ctx context.Context) (map[string]*rsa.PublicKey, error) {
	discoveryURL := strings.TrimRight(s.issuer, "/") + "/.well-known/openid-configuration"
	var discovery discoveryDocument
	if err := getJSON(ctx, s.client, discoveryURL, nil, &discovery); err != nil {
		return nil, fmt.Errorf("%w: %w", errIssuerUnavailable, err)
	}
	if discovery.Issuer != s.issuer {
		return nil, fmt.Errorf("%w: discovery document issuer %q does not match the configured issuer %q", errIssuerUnavailable, discovery.Issuer, s.issuer)
	}
	if discovery.JWKSURI == "" {
		return nil, fmt.Errorf("%w: discovery document has no jwks_uri", errIssuerUnavailable)
	}

	var jwks jwksDocument
	if err := getJSON(ctx, s.client, discovery.JWKSURI, nil, &jwks); err != nil {
		return nil, fmt.Errorf("%w: %w", errIssuerUnavailable, err)
	}

	keys := make(map[string]*rsa.PublicKey, len(jwks.Keys))
	for _, jwk := range jwks.Keys {
		if jwk.Kty != "RSA" || (jwk.Use != "" && jwk.Use != "sig") {
			continue
		}
		key, err := jwk.publicKey()
		if err != nil {
			return nil, fmt.Errorf("%w: %w", errIssuerUnavailable, err)
		}
		keys[jwk.Kid] = key
	}
	return keys, nil
}

func (k jsonWebKey) publicKey() (*rsa.PublicKey, error) {
	modulus, err := decodeJWKNumber(k.N)
	if err != nil {
		return nil, fmt.Errorf("signing key %q has an invalid modulus: %w", k.Kid, err)
	}
	exponent, err := decodeJWKNumber(k.E)
	if err != nil {
		return nil, fmt.Errorf("signing key %q has an invalid exponent: %w", k.Kid, err)
	}
	if modulus.Sign() <= 0 {
		return nil, fmt.Errorf("signing key %q has an empty modulus", k.Kid)
	}
	if !exponent.IsInt64() || exponent.Int64() <= 0 || exponent.Int64() > math.MaxInt32 {
		return nil, fmt.Errorf("signing key %q has an out-of-range exponent", k.Kid)
	}
	return &rsa.PublicKey{N: modulus, E: int(exponent.Int64())}, nil
}

func decodeJWKNumber(value string) (*big.Int, error) {
	if value == "" {
		return nil, errors.New("value is empty")
	}
	decoded, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(value, "="))
	if err != nil {
		return nil, err
	}
	return new(big.Int).SetBytes(decoded), nil
}

func getJSON(ctx context.Context, client *http.Client, url string, header http.Header, target any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	if header != nil {
		req.Header = header
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("%s returned %s", url, resp.Status)
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, maxResponseBytes)).Decode(target); err != nil {
		return fmt.Errorf("decode %s: %w", url, err)
	}
	return nil
}
