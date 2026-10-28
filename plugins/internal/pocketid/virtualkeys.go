package pocketid

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"
)

var (
	// errVirtualKeysUnavailable marks a management API failure, reported as 503.
	errVirtualKeysUnavailable = errors.New("virtual key lookup unavailable")
	errVirtualKeyNotFound     = errors.New("virtual key not found")
	errVirtualKeyInactive     = errors.New("virtual key inactive")
)

const (
	// virtualKeyPageSize is the page size the Plugin asks the management API
	// for, not the page the API returns.
	virtualKeyPageSize = 100
	// maxVirtualKeyPages bounds how far a lookup pages through results.
	maxVirtualKeyPages = 100
	// virtualKeyRecheckInterval is how long a value Bifrost refused but a
	// recheck found still valid keeps later refusals from forcing another
	// lookup.
	virtualKeyRecheckInterval = 30 * time.Second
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
	// dropped remembers the value a status signal removed for each name, so a
	// refetch that finds the same value again can start its quiet window.
	dropped map[string]string
	// quiet holds values Bifrost refused that a recheck found still valid,
	// until when further signals for them are ignored.
	quiet map[string]time.Time

	// fetch shares one lookup per name, so concurrent misses for a name cost
	// one management API request.
	fetch singleflight.Group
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

	waiter := r.fetch.DoChan(name, func() (any, error) {
		return r.resolveUncached(context.WithoutCancel(ctx), name)
	})
	select {
	case <-ctx.Done():
		return "", fmt.Errorf("%w: %w", errVirtualKeysUnavailable, ctx.Err())
	case result := <-waiter:
		if result.Err != nil {
			return "", result.Err
		}
		return result.Val.(string), nil
	}
}

// resolveUncached looks the name up and caches its value. A failure is shared
// with the callers waiting on the same name, and nothing is cached.
func (r *virtualKeyResolver) resolveUncached(ctx context.Context, name string) (string, error) {
	if value, ok := r.cached(name); ok {
		return value, nil
	}
	value, err := r.lookup(ctx, name)
	if errors.Is(err, errVirtualKeyNotFound) || errors.Is(err, errVirtualKeyInactive) {
		// The refusal that dropped the name was justified, so a later
		// lookup finding the value again must not quiet the next one.
		r.mu.Lock()
		delete(r.dropped, name)
		r.mu.Unlock()
	}
	if err != nil {
		return "", err
	}
	r.store(name, value)
	return value, nil
}

// store caches a value. When a status signal dropped this name and the lookup
// found the same value again, Bifrost refused a key that is still valid, so
// further signals for that value are ignored for a while.
func (r *virtualKeyResolver) store(name, value string) {
	now := time.Now()

	r.mu.Lock()
	defer r.mu.Unlock()
	if r.values == nil {
		r.values = make(map[string]string)
	}
	r.values[name] = value
	if dropped := r.dropped[name]; dropped != "" {
		if dropped == value {
			if r.quiet == nil {
				r.quiet = make(map[string]time.Time)
			}
			r.quiet[value] = now.Add(virtualKeyRecheckInterval)
		}
		delete(r.dropped, name)
	}
}

// forget drops every name cached with value after Bifrost refused it, so the
// next request refetches. A value a recheck found still valid is left alone
// for virtualKeyRecheckInterval: 403 also answers a blocked model or a
// passthrough Upstream's own refusal, which would otherwise cost a lookup per
// request. Values that were never cached leave no trace.
func (r *virtualKeyResolver) forget(value string) {
	now := time.Now()

	r.mu.Lock()
	defer r.mu.Unlock()
	if until, ok := r.quiet[value]; ok {
		if now.Before(until) {
			return
		}
		delete(r.quiet, value)
	}
	for name, cached := range r.values {
		if cached != value {
			continue
		}
		delete(r.values, name)
		if r.dropped == nil {
			r.dropped = make(map[string]string)
		}
		r.dropped[name] = value
	}
}

// forgetRenamed drops cached names other than name whose value is value:
// governance resolved value under name, so an older name for that value is
// stale without Bifrost ever refusing the value. Renames are not throttled.
func (r *virtualKeyResolver) forgetRenamed(value, name string) {
	if !r.hasStaleName(value, name) {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	for cachedName, cached := range r.values {
		if cached == value && cachedName != name {
			delete(r.values, cachedName)
			delete(r.dropped, cachedName)
		}
	}
}

// hasStaleName keeps the per-chunk post hook to a read lock when there is
// nothing to drop.
func (r *virtualKeyResolver) hasStaleName(value, name string) bool {
	r.mu.RLock()
	defer r.mu.RUnlock()
	for cachedName, cached := range r.values {
		if cached == value && cachedName != name {
			return true
		}
	}
	return false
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
