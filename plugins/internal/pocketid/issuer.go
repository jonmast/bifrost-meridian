package pocketid

import (
	"bytes"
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
	"golang.org/x/sync/singleflight"
)

// errIssuerUnavailable marks a server-side failure fetching or trusting the
// issuer's metadata, which surfaces as 503 rather than a rejected token.
var errIssuerUnavailable = errors.New("issuer unavailable")

// errUnknownSigningKey marks a kid the issuer does not publish.
var errUnknownSigningKey = errors.New("unknown signing key")

// errUnexpectedStatus marks a response postJSON could not decode for its status.
var errUnexpectedStatus = errors.New("unexpected status")

const (
	maxResponseBytes = 1 << 20

	// keyRefetchInterval is how long a failed fetch or a refetch after an
	// unknown kid keeps later requests from trying the issuer again.
	keyRefetchInterval = 30 * time.Second

	// keyMaxAge is how long fetched signing keys are trusted before the next
	// uncached token refreshes them.
	keyMaxAge = time.Hour
)

// httpClient serves both the issuer and the management API. The default
// transport keeps HTTP(S)_PROXY and NO_PROXY working.
var httpClient = http.Client{Timeout: 5 * time.Second}

// keySource caches the issuer's signing keys and the outcome of the last
// fetch that failed or followed an unknown kid.
type keySource struct {
	issuer string
	client *http.Client

	// clock reads the current time; nil means time.Now. Tests pin it through
	// SetKeyClock in export_test.go.
	clock func() time.Time

	mu          sync.Mutex
	keys        map[string]*rsa.PublicKey
	fetchedAt   time.Time
	lastAttempt time.Time
	lastErr     error

	// fetch shares one refetch between every request waiting for it, so a
	// stalled issuer never holds a lock the other requests need.
	fetch singleflight.Group
}

func (s *keySource) verificationKeys(ctx context.Context, token *jwt.Token) (any, error) {
	kid, _ := token.Header["kid"].(string)

	keys, fetchedAt, lastAttempt, lastErr := s.snapshot()
	now := s.now()

	// A token without a kid needs the complete set, and an unknown kid may
	// mean rotation. Both are worth a refetch once the keys are old or the kid
	// is new, unless the last attempt is still throttled.
	needFetch := keys == nil || now.Sub(fetchedAt) >= keyMaxAge
	if !needFetch && kid != "" {
		_, known := keys[kid]
		needFetch = !known
	}
	if needFetch && !withinThrottle(lastAttempt, now) {
		refetched, err := s.refresh(ctx, keys != nil)
		if err != nil {
			if keys == nil {
				return nil, err
			}
			// Pocket ID being down must not break tokens signed with a key
			// that is already cached.
			lastErr = err
		} else {
			keys, lastErr = refetched, nil
		}
	}

	if keys == nil {
		if lastErr != nil {
			return nil, lastErr
		}
		return nil, fmt.Errorf("%w: no signing keys fetched", errIssuerUnavailable)
	}

	if kid == "" {
		set := jwt.VerificationKeySet{Keys: make([]jwt.VerificationKey, 0, len(keys))}
		for _, key := range keys {
			set.Keys = append(set.Keys, key)
		}
		if len(set.Keys) == 0 {
			return nil, fmt.Errorf("%w: the issuer publishes no RSA signing keys", errIssuerUnavailable)
		}
		return set, nil
	}

	if key, ok := keys[kid]; ok {
		return key, nil
	}
	// A refetch another request completed while this one was throttled may
	// have brought the kid.
	if key, ok := s.cachedKey(kid); ok {
		return key, nil
	}
	if lastErr != nil {
		// An issuer outage answers 503, so a bad refetch doesn't look like an
		// unknown key to every client.
		return nil, lastErr
	}
	return nil, unknownSigningKey(kid)
}

// now reads the injected clock, defaulting to time.Now.
func (s *keySource) now() time.Time {
	if s.clock == nil {
		return time.Now()
	}
	return s.clock()
}

// snapshot reads the cache state under the lock. The keys map is replaced, not
// mutated, so the caller can read it after unlocking.
func (s *keySource) snapshot() (keys map[string]*rsa.PublicKey, fetchedAt, lastAttempt time.Time, lastErr error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.keys, s.fetchedAt, s.lastAttempt, s.lastErr
}

func (s *keySource) cachedKey(kid string) (*rsa.PublicKey, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	key, ok := s.keys[kid]
	return key, ok
}

// refresh fetches the keys once for every caller waiting on them. The fetch
// runs without the triggering request's cancellation, so one client giving up
// cannot fail it; each caller stops waiting when its own ctx ends.
func (s *keySource) refresh(ctx context.Context, refetch bool) (map[string]*rsa.PublicKey, error) {
	waiter := s.fetch.DoChan("keys", func() (any, error) {
		return s.fetchAndStore(context.WithoutCancel(ctx), refetch)
	})
	select {
	case <-ctx.Done():
		return nil, fmt.Errorf("%w: %w", errIssuerUnavailable, ctx.Err())
	case result := <-waiter:
		if result.Err != nil {
			return nil, result.Err
		}
		return result.Val.(map[string]*rsa.PublicKey), nil
	}
}

// fetchAndStore holds the lock only to update state, never across the network
// calls.
func (s *keySource) fetchAndStore(ctx context.Context, refetch bool) (map[string]*rsa.PublicKey, error) {
	// A caller that read the state before another caller's fetch finished
	// reuses that fetch's outcome instead of starting a second one.
	s.mu.Lock()
	if withinThrottle(s.lastAttempt, s.now()) || (!refetch && s.keys != nil) {
		keys, err := s.keys, s.lastErr
		s.mu.Unlock()
		if err != nil {
			return nil, err
		}
		return keys, nil
	}
	s.mu.Unlock()

	keys, err := s.fetchSigningKeys(ctx)
	now := s.now()

	s.mu.Lock()
	defer s.mu.Unlock()
	// A successful initial fetch leaves the throttle alone, so the first
	// token with a new kid still triggers a refetch.
	if err != nil || refetch {
		s.lastAttempt = now
	}
	if err != nil {
		s.lastErr = err
		return nil, err
	}
	s.keys, s.fetchedAt, s.lastErr = keys, now, nil
	return keys, nil
}

func withinThrottle(last, now time.Time) bool {
	return !last.IsZero() && now.Sub(last) < keyRefetchInterval
}

func unknownSigningKey(kid string) error {
	return fmt.Errorf("%w: %q", errUnknownSigningKey, kid)
}

type discoveryDocument struct {
	Issuer           string `json:"issuer"`
	JWKSURI          string `json:"jwks_uri"`
	UserinfoEndpoint string `json:"userinfo_endpoint"`
}

// discover fetches the issuer's discovery document and checks it names the
// configured issuer.
func discover(ctx context.Context, client *http.Client, issuer string) (discoveryDocument, error) {
	discoveryURL := strings.TrimRight(issuer, "/") + "/.well-known/openid-configuration"
	var discovery discoveryDocument
	if err := getJSON(ctx, client, discoveryURL, nil, &discovery); err != nil {
		return discoveryDocument{}, fmt.Errorf("%w: %w", errIssuerUnavailable, err)
	}
	if discovery.Issuer != issuer {
		return discoveryDocument{}, fmt.Errorf("%w: discovery document issuer %q does not match the configured issuer %q", errIssuerUnavailable, discovery.Issuer, issuer)
	}
	return discovery, nil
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
	discovery, err := discover(ctx, s.client, s.issuer)
	if err != nil {
		return nil, err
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

// postJSON sends body and decodes a 200 response into target. Any other status
// is returned with errUnexpectedStatus, so the caller can act on a 409.
func postJSON(ctx context.Context, client *http.Client, url string, header http.Header, body, target any) (int, error) {
	encoded, err := json.Marshal(body)
	if err != nil {
		return 0, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(encoded))
	if err != nil {
		return 0, err
	}
	if header != nil {
		req.Header = header.Clone()
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return resp.StatusCode, fmt.Errorf("%w: %s returned %s", errUnexpectedStatus, url, resp.Status)
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, maxResponseBytes)).Decode(target); err != nil {
		return resp.StatusCode, fmt.Errorf("decode %s: %w", url, err)
	}
	return resp.StatusCode, nil
}
