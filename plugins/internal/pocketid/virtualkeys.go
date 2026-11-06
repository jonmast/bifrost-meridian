package pocketid

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"
)

var (
	// errVirtualKeysUnavailable marks a management API failure, reported as 503.
	errVirtualKeysUnavailable = errors.New("virtual key lookup unavailable")
	errVirtualKeyNotFound     = errors.New("virtual key not found")
	errVirtualKeyInactive     = errors.New("virtual key inactive")
	// errMachineLimit marks a user and client with max_machines keys already.
	errMachineLimit = errors.New("machine limit reached")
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
	logger     *slog.Logger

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

// virtualKey is what the Plugin reads of a key the management API lists: its
// value for the swap, the rest to copy when it is a template.
type virtualKey struct {
	Name              string           `json:"name"`
	Value             string           `json:"value"`
	IsActive          *bool            `json:"is_active"`
	AllowAllProviders bool             `json:"allow_all_providers"`
	ProviderConfigs   []providerConfig `json:"provider_configs"`
	TeamID            *string          `json:"team_id"`
	CustomerID        *string          `json:"customer_id"`
}

type providerConfig struct {
	Provider          string   `json:"provider"`
	Weight            *float64 `json:"weight"`
	AllowedModels     []string `json:"allowed_models"`
	BlacklistedModels []string `json:"blacklisted_models"`
	AllowAllKeys      bool     `json:"allow_all_keys"`
	Keys              []struct {
		KeyID string `json:"key_id"`
	} `json:"keys"`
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

// lookup finds an active key's value by its exact name.
func (r *virtualKeyResolver) lookup(ctx context.Context, name string) (string, error) {
	key, err := r.find(ctx, name)
	if err != nil {
		return "", err
	}
	if key.IsActive != nil && !*key.IsActive {
		return "", fmt.Errorf("%w: %q", errVirtualKeyInactive, name)
	}
	return key.Value, nil
}

// find pages through the management API's search results until it finds the
// exact name. The search is a substring match, so a name that is a substring of
// many others sorts past the first page.
func (r *virtualKeyResolver) find(ctx context.Context, name string) (virtualKey, error) {
	var found *virtualKey
	err := r.scan(ctx, name, func(key virtualKey) bool {
		if key.Name != name {
			return true
		}
		found = &key
		return false
	})
	if err != nil {
		return virtualKey{}, err
	}
	if found == nil {
		return virtualKey{}, fmt.Errorf("%w: %q", errVirtualKeyNotFound, name)
	}
	return *found, nil
}

// scan calls visit with every key the management API's search for search
// lists, until visit returns false.
func (r *virtualKeyResolver) scan(ctx context.Context, search string, visit func(virtualKey) bool) error {
	offset := 0
	for page := 0; page < maxVirtualKeyPages; page++ {
		endpoint := fmt.Sprintf("%s/api/governance/virtual-keys?search=%s&limit=%d&offset=%d",
			r.gatewayURL, url.QueryEscape(search), virtualKeyPageSize, offset)
		var list virtualKeyList
		if err := getJSON(ctx, r.client, endpoint, http.Header{setupTokenHeader: {r.setupToken}}, &list); err != nil {
			return fmt.Errorf("%w: %w", errVirtualKeysUnavailable, err)
		}

		for _, key := range list.VirtualKeys {
			if !visit(key) {
				return nil
			}
		}

		if len(list.VirtualKeys) == 0 {
			break
		}
		offset += len(list.VirtualKeys)
		if offset >= list.TotalCount {
			break
		}
	}
	return nil
}

// newKey is a Virtual Key auto-creation makes: name is prefix, the user and
// client, plus the machine when the client named one.
type newKey struct {
	name        string
	prefix      string
	template    string
	maxKeys     int
	description string
}

// create makes the key from its template once for every request waiting on
// that name, and caches its value.
func (r *virtualKeyResolver) create(ctx context.Context, key newKey) (string, error) {
	waiter := r.fetch.DoChan("create\n"+key.name, func() (any, error) {
		return r.createUncached(context.WithoutCancel(ctx), key)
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

func (r *virtualKeyResolver) createUncached(ctx context.Context, key newKey) (string, error) {
	// A request that missed just before another one created the key finds it
	// here, and so does one racing the dashboard.
	value, err := r.resolveUncached(ctx, key.name)
	if !errors.Is(err, errVirtualKeyNotFound) {
		return value, err
	}

	// Deactivated keys still count, so deactivating doesn't free a slot.
	count := 0
	err = r.scan(ctx, key.prefix, func(existing virtualKey) bool {
		if existing.Name == key.prefix || strings.HasPrefix(existing.Name, key.prefix+" ") {
			count++
		}
		return true
	})
	if err != nil {
		return "", err
	}
	if count >= key.maxKeys {
		return "", fmt.Errorf("%w: %d keys start %q", errMachineLimit, count, key.prefix)
	}

	template, err := r.find(ctx, key.template)
	if errors.Is(err, errVirtualKeyNotFound) {
		return "", fmt.Errorf("%w: template virtual key %q not found", errVirtualKeysUnavailable, key.template)
	}
	if err != nil {
		return "", err
	}

	var created struct {
		VirtualKey virtualKey `json:"virtual_key"`
	}
	status, err := postJSON(ctx, r.client, r.gatewayURL+"/api/governance/virtual-keys",
		http.Header{setupTokenHeader: {r.setupToken}}, createRequest(key, template), &created)
	switch {
	case status == http.StatusConflict:
		// Created elsewhere since the lookup above.
		return r.resolveUncached(ctx, key.name)
	case err != nil:
		return "", fmt.Errorf("%w: create %q: %w", errVirtualKeysUnavailable, key.name, err)
	case created.VirtualKey.Value == "":
		return r.resolveUncached(ctx, key.name)
	}
	r.logger.Info("pocket-id: virtual key created", "virtual_key", key.name, "template", key.template)
	r.store(key.name, created.VirtualKey.Value)
	return created.VirtualKey.Value, nil
}

// createVirtualKeyRequest is the subset of Bifrost's create request a template
// is copied into: provider and model access, keys and owner. Budgets, rate
// limits, MCP and agent grants aren't copied, since copies of a budget would
// each spend separately; a team's budget covers every key in it.
type createVirtualKeyRequest struct {
	Name              string                 `json:"name"`
	Description       string                 `json:"description,omitempty"`
	ProviderConfigs   []createProviderConfig `json:"provider_configs,omitempty"`
	AllowAllProviders bool                   `json:"allow_all_providers,omitempty"`
	TeamID            *string                `json:"team_id,omitempty"`
	CustomerID        *string                `json:"customer_id,omitempty"`
	IsActive          bool                   `json:"is_active"`
}

type createProviderConfig struct {
	Provider          string   `json:"provider"`
	Weight            *float64 `json:"weight,omitempty"`
	AllowedModels     []string `json:"allowed_models,omitempty"`
	BlacklistedModels []string `json:"blacklisted_models,omitempty"`
	KeyIDs            []string `json:"key_ids,omitempty"`
}

func createRequest(key newKey, template virtualKey) createVirtualKeyRequest {
	req := createVirtualKeyRequest{
		Name:              key.name,
		Description:       key.description,
		AllowAllProviders: template.AllowAllProviders,
		TeamID:            template.TeamID,
		CustomerID:        template.CustomerID,
		IsActive:          true,
	}
	for _, pc := range template.ProviderConfigs {
		config := createProviderConfig{
			Provider:          pc.Provider,
			Weight:            pc.Weight,
			AllowedModels:     pc.AllowedModels,
			BlacklistedModels: pc.BlacklistedModels,
		}
		if pc.AllowAllKeys {
			config.KeyIDs = []string{"*"}
		} else {
			for _, k := range pc.Keys {
				config.KeyIDs = append(config.KeyIDs, k.KeyID)
			}
		}
		req.ProviderConfigs = append(req.ProviderConfigs, config)
	}
	return req
}
