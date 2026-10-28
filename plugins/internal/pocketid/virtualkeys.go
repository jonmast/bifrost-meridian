package pocketid

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"sync"
)

var (
	// errVirtualKeysUnavailable marks a management API failure, reported as 503.
	errVirtualKeysUnavailable = errors.New("virtual key lookup unavailable")
	errVirtualKeyNotFound     = errors.New("virtual key not found")
	errVirtualKeyInactive     = errors.New("virtual key inactive")
)

const (
	// virtualKeyPageSize is the page the management API search returns.
	virtualKeyPageSize = 100
	// maxVirtualKeyPages bounds how far a lookup pages through results.
	maxVirtualKeyPages = 100
)

// virtualKeyResolver maps a Virtual Key name to its value, remembering the
// values it found. Misses are not cached, so a key created later is picked up
// by the next request.
type virtualKeyResolver struct {
	gatewayURL string
	setupToken string
	client     *http.Client

	mu     sync.RWMutex
	values map[string]string

	// fetch serialises cache misses so concurrent requests for one name share
	// a single management API lookup.
	fetch sync.Mutex
}

type virtualKeyList struct {
	VirtualKeys []virtualKey `json:"virtual_keys"`
	TotalCount  int          `json:"total_count"`
}

type virtualKey struct {
	Name     string `json:"name"`
	Value    string `json:"value"`
	IsActive *bool  `json:"is_active"`
}

func (r *virtualKeyResolver) resolve(ctx context.Context, name string) (string, error) {
	if value, ok := r.cached(name); ok {
		return value, nil
	}

	r.fetch.Lock()
	defer r.fetch.Unlock()
	// Another request may have filled the cache while this one waited.
	if value, ok := r.cached(name); ok {
		return value, nil
	}

	value, err := r.lookup(ctx, name)
	if err != nil {
		return "", err
	}

	r.mu.Lock()
	defer r.mu.Unlock()
	if r.values == nil {
		r.values = make(map[string]string)
	}
	r.values[name] = value
	return value, nil
}

// forget drops every name cached with value, so the next request for it
// refetches.
func (r *virtualKeyResolver) forget(value string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for name, cached := range r.values {
		if cached == value {
			delete(r.values, name)
		}
	}
}

func (r *virtualKeyResolver) cached(name string) (string, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	value, ok := r.values[name]
	return value, ok
}

// lookup pages through the management API's search results until it finds the
// exact name. The search is a substring match, so a name that is a substring of
// many others sorts past the first page.
func (r *virtualKeyResolver) lookup(ctx context.Context, name string) (string, error) {
	offset := 0
	for page := 0; page < maxVirtualKeyPages; page++ {
		endpoint := fmt.Sprintf("%s/api/governance/virtual-keys?search=%s&limit=%d&offset=%d",
			r.gatewayURL, url.QueryEscape(name), virtualKeyPageSize, offset)
		var list virtualKeyList
		if err := getJSON(ctx, r.client, endpoint, http.Header{setupTokenHeader: {r.setupToken}}, &list); err != nil {
			return "", fmt.Errorf("%w: %w", errVirtualKeysUnavailable, err)
		}

		for _, key := range list.VirtualKeys {
			if key.Name != name {
				continue
			}
			if key.IsActive != nil && !*key.IsActive {
				return "", fmt.Errorf("%w: %q", errVirtualKeyInactive, name)
			}
			return key.Value, nil
		}

		if len(list.VirtualKeys) == 0 {
			break
		}
		offset += len(list.VirtualKeys)
		if offset >= list.TotalCount {
			break
		}
	}
	return "", fmt.Errorf("%w: %q", errVirtualKeyNotFound, name)
}
