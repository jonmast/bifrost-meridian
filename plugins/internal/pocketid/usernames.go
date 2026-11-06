package pocketid

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"sync"

	"golang.org/x/sync/singleflight"
)

// usernameSource names a Pocket ID subject for an auto-created Virtual Key. An
// access token carries no username, so it asks the issuer's userinfo endpoint
// with the token being checked, once per subject.
type usernameSource struct {
	issuer string
	client *http.Client

	mu    sync.RWMutex
	names map[string]string

	// fetch shares one userinfo request per subject.
	fetch singleflight.Group
}

type userinfo struct {
	Subject           string `json:"sub"`
	PreferredUsername string `json:"preferred_username"`
}

func (u *usernameSource) lookup(ctx context.Context, subject, token string) (string, error) {
	if name, ok := u.cached(subject); ok {
		return name, nil
	}
	waiter := u.fetch.DoChan(subject, func() (any, error) {
		return u.fetchAndStore(context.WithoutCancel(ctx), subject, token)
	})
	select {
	case <-ctx.Done():
		return "", fmt.Errorf("%w: %w", errIssuerUnavailable, ctx.Err())
	case result := <-waiter:
		if result.Err != nil {
			return "", result.Err
		}
		return result.Val.(string), nil
	}
}

func (u *usernameSource) cached(subject string) (string, bool) {
	u.mu.RLock()
	defer u.mu.RUnlock()
	name, ok := u.names[subject]
	return name, ok
}

func (u *usernameSource) fetchAndStore(ctx context.Context, subject, token string) (string, error) {
	discovery, err := discover(ctx, u.client, u.issuer)
	if err != nil {
		return "", err
	}
	if discovery.UserinfoEndpoint == "" {
		return "", fmt.Errorf("%w: discovery document has no userinfo_endpoint", errIssuerUnavailable)
	}
	var info userinfo
	if err := getJSON(ctx, u.client, discovery.UserinfoEndpoint, http.Header{"Authorization": {"Bearer " + token}}, &info); err != nil {
		return "", fmt.Errorf("%w: %w", errIssuerUnavailable, err)
	}
	if info.Subject != subject {
		return "", fmt.Errorf("%w: userinfo answered for another subject", errIssuerUnavailable)
	}

	// A space separates the parts of an auto-created key's name.
	name := strings.Join(strings.Fields(info.PreferredUsername), "-")
	if name == "" {
		name = subject
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.names == nil {
		u.names = make(map[string]string)
	}
	u.names[subject] = name
	return name, nil
}
