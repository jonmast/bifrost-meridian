package pocketid

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
)

var (
	// errVirtualKeysUnavailable marks a management API failure, reported as 503.
	errVirtualKeysUnavailable = errors.New("virtual key lookup unavailable")
	errVirtualKeyNotFound     = errors.New("virtual key not found")
	errVirtualKeyInactive     = errors.New("virtual key inactive")
)

// virtualKeyResolver maps a Virtual Key name to its value.
type virtualKeyResolver struct {
	gatewayURL string
	setupToken string
	client     *http.Client
}

type virtualKeyList struct {
	VirtualKeys []struct {
		Name     string `json:"name"`
		Value    string `json:"value"`
		IsActive *bool  `json:"is_active"`
	} `json:"virtual_keys"`
}

func (r *virtualKeyResolver) resolve(ctx context.Context, name string) (string, error) {
	endpoint := r.gatewayURL + "/api/governance/virtual-keys?search=" +
		url.QueryEscape(name) + "&limit=100"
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
	return "", fmt.Errorf("%w: %q", errVirtualKeyNotFound, name)
}
