package pocketid

import (
	"crypto/sha256"
	"sync"
	"time"
)

// maxCheckedTokens bounds the memory the token cache can hold.
const maxCheckedTokens = 4096

// checkedToken is what a verified token asserts and the instant the parser
// stops accepting it.
type checkedToken struct {
	subject    string
	clientID   string
	validUntil time.Time
}

type tokenFingerprint [sha256.Size]byte

// tokenCache remembers verified tokens by hash so a repeat request skips the
// signature and claims work.
type tokenCache struct {
	mu      sync.RWMutex
	entries map[tokenFingerprint]checkedToken
}

func fingerprint(token string) tokenFingerprint {
	return sha256.Sum256([]byte(token))
}

func (c *tokenCache) get(token string, now time.Time) (checkedToken, bool) {
	digest := fingerprint(token)

	c.mu.RLock()
	cached, ok := c.entries[digest]
	c.mu.RUnlock()
	if !ok {
		return checkedToken{}, false
	}
	if !now.Before(cached.validUntil) {
		c.mu.Lock()
		delete(c.entries, digest)
		c.mu.Unlock()
		return checkedToken{}, false
	}
	return cached, true
}

func (c *tokenCache) put(token string, cached checkedToken, now time.Time) {
	digest := fingerprint(token)

	c.mu.Lock()
	defer c.mu.Unlock()
	if c.entries == nil {
		c.entries = make(map[tokenFingerprint]checkedToken)
	}
	if _, exists := c.entries[digest]; !exists && len(c.entries) >= maxCheckedTokens {
		for key, entry := range c.entries {
			if !now.Before(entry.validUntil) {
				delete(c.entries, key)
			}
		}
		if len(c.entries) >= maxCheckedTokens {
			for key := range c.entries {
				delete(c.entries, key)
				break
			}
		}
	}
	c.entries[digest] = cached
}
