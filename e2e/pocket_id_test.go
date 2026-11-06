//go:build e2e

package e2e

import (
	"bytes"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"math/big"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"
)

// Must match testdata/pocket-id-values.yaml.tmpl.
const (
	pocketIDIssuer         = "pocket-id"
	pocketIDAudience       = "https://bifrost.e2e.test"
	pocketIDSubject        = "e2e-user"
	pocketIDClientOpenCode = "e2e-opencode"
	pocketIDClientPi       = "e2e-pi"
	pocketIDClientAuto     = "e2e-auto"
	pocketIDUsername       = "e2e-alice"
	pocketIDTemplate       = "e2e-template"
)

// The pocket-id Plugin swaps a Pocket ID token on either credential header for
// the Virtual Key mapped to its user and client before Bifrost authenticates
// the request. Invalid tokens never reach an Upstream, valid ones never reach
// one either, and pasted Virtual Keys keep working.
func TestPocketIDTokenSwappedForVirtualKey(t *testing.T) {
	t.Parallel()

	key := pocketIDKey(t)
	attackerKey := pocketIDKey(t)
	const kid = "e2e-pocket-id-key"
	jwks := pocketIDJWKS(t, &key.PublicKey, kid)

	// The Gateway reaches the stub at gw.Upstream("pocket-id").URL, so building
	// the issuer from r.Host makes discovery self-consistent.
	issuerStub := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		base := "http://" + r.Host
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/.well-known/openid-configuration":
			if err := json.NewEncoder(w).Encode(map[string]string{
				"issuer":            base,
				"jwks_uri":          base + "/jwks",
				"userinfo_endpoint": base + "/userinfo",
			}); err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
			}
		case "/jwks":
			_, _ = w.Write(jwks)
		case "/userinfo":
			// The Plugin asks only with a token it has checked, so the stub
			// answers for the token's subject without verifying it.
			sub, ok := pocketIDTokenSubject(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "))
			if !ok {
				http.Error(w, "bad token", http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]string{"sub": sub, "preferred_username": pocketIDUsername})
		default:
			http.NotFound(w, r)
		}
	})

	gw := Start(t, Options{
		Upstreams: []string{"openai", "anthropic", pocketIDIssuer},
		Handlers:  map[string]http.Handler{pocketIDIssuer: issuerStub},
		Values:    []string{"testdata/virtual-keys-values.yaml.tmpl", "testdata/pocket-id-values.yaml.tmpl"},
	})
	issuer := gw.Upstream(pocketIDIssuer).URL

	// The Plugin resolves each mapping by name on first use, so the Virtual Keys
	// only need to exist before the first swapped request.
	gw.CreateVirtualKey(pocketIDClientOpenCode)
	gw.CreateVirtualKey(pocketIDClientPi)

	var minted []string
	mintWith := func(k *rsa.PrivateKey, overrides map[string]any) string {
		now := time.Now()
		claims := map[string]any{
			"iss":       issuer,
			"aud":       []string{pocketIDAudience},
			"sub":       pocketIDSubject,
			"client_id": pocketIDClientOpenCode,
			"iat":       now.Unix(),
			"exp":       now.Add(time.Hour).Unix(),
		}
		for name, v := range overrides {
			claims[name] = v
		}
		token := pocketIDSign(t, k, kid, claims)
		minted = append(minted, token)
		return token
	}
	mint := func(overrides map[string]any) string { return mintWith(key, overrides) }

	type route struct {
		name, path string
		body       any
		deliver    func(*http.Request, string)
	}
	routes := []route{
		{
			name: "Bearer on /v1",
			path: "/v1/chat/completions",
			body: map[string]any{
				"model":    "openai/" + StubModel,
				"messages": []map[string]string{{"role": "user", "content": "hi"}},
			},
			deliver: func(r *http.Request, token string) {
				r.Header.Set("Authorization", "Bearer "+token)
			},
		},
		{
			name: "x-api-key on /anthropic_passthrough",
			path: "/anthropic_passthrough/v1/messages",
			body: map[string]any{
				"model":      StubModel,
				"max_tokens": 16,
				"messages":   []map[string]string{{"role": "user", "content": "hi"}},
			},
			deliver: func(r *http.Request, token string) {
				r.Header.Set("x-api-key", token)
			},
		},
	}
	send := func(rt route, token, requestID string) (*http.Response, []byte) {
		req := NewRequest(t, http.MethodPost, rt.path, "", rt.body)
		req.Header.Set("anthropic-version", "2023-06-01")
		rt.deliver(req, token)
		if requestID != "" {
			req.Header.Set("x-request-id", requestID)
		}
		return gw.Do(req)
	}
	upstreamCalls := func() int {
		return len(gw.Upstream("openai").Requests()) + len(gw.Upstream("anthropic").Requests())
	}

	t.Run("bearer token on /v1", func(t *testing.T) {
		const id = "req-e2e-pocket-id-bearer"
		resp, body := send(routes[0], mint(nil), id)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("%s: status %s, want 200: %s", routes[0].name, resp.Status, body)
		}
		if got := gw.Log(id)["virtual_key_name"]; got != pocketIDClientOpenCode {
			t.Errorf("log virtual_key_name = %v, want %s", got, pocketIDClientOpenCode)
		}
	})

	t.Run("x-api-key token on /anthropic_passthrough", func(t *testing.T) {
		const id = "req-e2e-pocket-id-api-key"
		token := mint(map[string]any{"client_id": pocketIDClientPi})
		resp, body := send(routes[1], token, id)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("%s: status %s, want 200: %s", routes[1].name, resp.Status, body)
		}
		if got := gw.Log(id)["virtual_key_name"]; got != pocketIDClientPi {
			t.Errorf("log virtual_key_name = %v, want %s", got, pocketIDClientPi)
		}
	})

	t.Run("invalid tokens are rejected before any Upstream", func(t *testing.T) {
		now := time.Now()
		// Bifrost also answers 401 to a request with no Virtual Key, so each
		// case checks for the Plugin's reason, not just the status.
		cases := []struct {
			name, reason, token string
		}{
			{"expired", "token expired", mint(map[string]any{
				"iat": now.Add(-2 * time.Hour).Unix(),
				"exp": now.Add(-time.Hour).Unix(),
			})},
			{"wrong audience", "wrong audience", mint(map[string]any{"aud": []string{"https://other.e2e.test"}})},
			{"wrong issuer", "wrong issuer", mint(map[string]any{"iss": "http://wrong-issuer.e2e.test"})},
			{"badly signed", "bad signature", mintWith(attackerKey, nil)},
		}
		for _, tc := range cases {
			for _, rt := range routes {
				before := upstreamCalls()
				resp, body := send(rt, tc.token, "")
				if resp.StatusCode != http.StatusUnauthorized || !bytes.Contains(body, []byte("invalid Pocket ID token: "+tc.reason)) {
					t.Errorf("%s token on %s: status %s, want 401 naming %q: %s", tc.name, rt.name, resp.Status, tc.reason, body)
				}
				if n := upstreamCalls() - before; n != 0 {
					t.Errorf("%s token on %s reached the stub Upstreams %d times", tc.name, rt.name, n)
				}
			}
		}
	})

	t.Run("unmapped user is forbidden", func(t *testing.T) {
		token := mint(map[string]any{"sub": "e2e-stranger"})
		before := upstreamCalls()
		resp, body := send(routes[0], token, "")
		if resp.StatusCode != http.StatusForbidden {
			t.Errorf("%s with an unmapped subject: status %s, want 403: %s", routes[0].name, resp.Status, body)
		}
		if n := upstreamCalls() - before; n != 0 {
			t.Errorf("%s with an unmapped subject reached the stub Upstreams %d times", routes[0].name, n)
		}
	})

	// The template allows one provider on every key, so the copies prove the
	// create request Bifrost accepts, and the log names the key per machine.
	t.Run("auto-created Virtual Key per machine", func(t *testing.T) {
		gw.manage(http.MethodPost, "/api/governance/virtual-keys", map[string]any{
			"name": pocketIDTemplate,
			"provider_configs": []map[string]any{{
				"provider": "openai", "allowed_models": []string{"*"}, "key_ids": []string{"*"},
			}},
		})
		for _, machine := range []string{"theseus", "erasmus", "theseus"} {
			id := "req-e2e-pocket-id-auto-" + machine + "-" + strconv.Itoa(len(minted))
			req := NewRequest(t, http.MethodPost, routes[0].path, "", routes[0].body)
			req.Header.Set("Authorization", "Bearer "+mint(map[string]any{"client_id": pocketIDClientAuto}))
			req.Header.Set("x-bifrost-machine", machine)
			req.Header.Set("x-request-id", id)
			resp, body := gw.Do(req)
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("machine %s: status %s, want 200: %s", machine, resp.Status, body)
			}
			want := pocketIDUsername + " Auto " + machine
			if got := gw.Log(id)["virtual_key_name"]; got != want {
				t.Errorf("machine %s: log virtual_key_name = %v, want %q", machine, got, want)
			}
		}
	})

	t.Run("pasted Virtual Key still works", func(t *testing.T) {
		vk := gw.CreateVirtualKey("e2e-pasted")
		resp, body := gw.Do(NewRequest(t, http.MethodPost, routes[0].path, vk, routes[0].body))
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("%s with a pasted Virtual Key: status %s, want 200: %s", routes[0].name, resp.Status, body)
		}
	})

	// One token covers every step: the Plugin caches the Virtual Key value, so
	// the first request after a change reaches Bifrost with the stale value and
	// Bifrost refuses it itself (403 inactive, 401 unknown). That response makes
	// the Plugin drop the value, so the next request is refused by the Plugin
	// after one refetch. Bifrost keeps accepting a renamed key's value, so that
	// first request succeeds; governance resolving the value under its new name
	// tells the Plugin to refetch.
	t.Run("Virtual Key changes are picked up", func(t *testing.T) {
		const pluginMessage = "no active Virtual Key is mapped to this Pocket ID user and client"
		token := mint(map[string]any{"client_id": pocketIDClientPi})
		request := func() (*http.Response, []byte) { return send(routes[0], token, "") }
		expectStatus := func(label string, want int) {
			t.Helper()
			resp, body := request()
			if resp.StatusCode != want {
				t.Fatalf("%s: status %s, want %d: %s", label, resp.Status, want, body)
			}
		}
		expectBifrostRefusal := func(label string, want int) {
			t.Helper()
			resp, body := request()
			if resp.StatusCode != want || bytes.Contains(body, []byte(pluginMessage)) {
				t.Fatalf("%s: status %s, want %d from Bifrost, not the Plugin: %s", label, resp.Status, want, body)
			}
		}
		expectPluginRefusal := func(label string) {
			t.Helper()
			resp, body := request()
			if resp.StatusCode != http.StatusForbidden || !bytes.Contains(body, []byte(pluginMessage)) {
				t.Fatalf("%s: status %s, want 403 naming %q: %s", label, resp.Status, pluginMessage, body)
			}
		}

		expectStatus("warm request", http.StatusOK)

		gw.UpdateVirtualKey(pocketIDClientPi, map[string]any{"is_active": false})
		expectBifrostRefusal("deactivated key", http.StatusForbidden)
		expectPluginRefusal("deactivated key, refetched")

		gw.UpdateVirtualKey(pocketIDClientPi, map[string]any{"is_active": true})
		expectStatus("reactivated key", http.StatusOK)

		gw.UpdateVirtualKey(pocketIDClientPi, map[string]any{"name": pocketIDClientPi + "-renamed"})
		expectStatus("renamed key", http.StatusOK)
		expectPluginRefusal("renamed key, refetched")
		gw.UpdateVirtualKey(pocketIDClientPi+"-renamed", map[string]any{"name": pocketIDClientPi})
		expectStatus("renamed key back", http.StatusOK)

		before := upstreamCalls()
		gw.DeleteVirtualKey(pocketIDClientPi)
		resp, body := request()
		if resp.StatusCode < 400 || resp.StatusCode >= 500 || bytes.Contains(body, []byte(pluginMessage)) {
			t.Fatalf("deleted key: status %s, want 4xx from Bifrost, not the Plugin: %s", resp.Status, body)
		}
		if n := upstreamCalls() - before; n != 0 {
			t.Errorf("deleted key reached the stub Upstreams %d times", n)
		}
		expectPluginRefusal("deleted key, refetched")
	})

	t.Run("Upstreams never see the token", func(t *testing.T) {
		var secrets []string
		for _, token := range minted {
			secrets = append(secrets, token, token[strings.LastIndex(token, ".")+1:])
		}
		check := func(stub string, r RecordedRequest) {
			for _, secret := range secrets {
				for h, vs := range r.Header {
					for _, v := range vs {
						if strings.Contains(v, secret) {
							t.Errorf("stub %s saw a minted token in header %s on %s", stub, h, r.Path)
						}
					}
				}
				if bytes.Contains(r.Body, []byte(secret)) {
					t.Errorf("stub %s saw a minted token in the body of %s", stub, r.Path)
				}
			}
		}
		for _, name := range []string{"openai", "anthropic"} {
			var inference int
			for _, r := range gw.Upstream(name).Requests() {
				if !strings.HasSuffix(r.Path, "/models") {
					inference++
				}
				check(name, r)
			}
			if inference == 0 {
				t.Errorf("stub %s got no inference requests; the check proves nothing", name)
			}
		}
		for _, r := range gw.Upstream(pocketIDIssuer).Requests() {
			// Userinfo is the token's own issuer, which needs the token.
			if r.Path != "/userinfo" {
				check(pocketIDIssuer, r)
			}
		}
	})
}

// pocketIDTokenSubject reads a token's sub without verifying it.
func pocketIDTokenSubject(token string) (string, bool) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return "", false
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return "", false
	}
	var claims struct {
		Sub string `json:"sub"`
	}
	if json.Unmarshal(payload, &claims) != nil || claims.Sub == "" {
		return "", false
	}
	return claims.Sub, true
}

func pocketIDKey(t *testing.T) *rsa.PrivateKey {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate RSA key: %v", err)
	}
	return key
}

func pocketIDJWKS(t *testing.T, pub *rsa.PublicKey, kid string) []byte {
	t.Helper()
	b, err := json.Marshal(map[string]any{"keys": []map[string]string{{
		"kty": "RSA",
		"kid": kid,
		"use": "sig",
		"alg": "RS256",
		"n":   base64.RawURLEncoding.EncodeToString(pub.N.Bytes()),
		"e":   base64.RawURLEncoding.EncodeToString(big.NewInt(int64(pub.E)).Bytes()),
	}}})
	if err != nil {
		t.Fatalf("marshal JWKS: %v", err)
	}
	return b
}

func pocketIDSign(t *testing.T, key *rsa.PrivateKey, kid string, claims map[string]any) string {
	t.Helper()
	header, err := json.Marshal(map[string]string{"alg": "RS256", "typ": "at+jwt", "kid": kid})
	if err != nil {
		t.Fatalf("marshal token header: %v", err)
	}
	payload, err := json.Marshal(claims)
	if err != nil {
		t.Fatalf("marshal token claims: %v", err)
	}
	input := base64.RawURLEncoding.EncodeToString(header) + "." + base64.RawURLEncoding.EncodeToString(payload)
	sum := sha256.Sum256([]byte(input))
	sig, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, sum[:])
	if err != nil {
		t.Fatalf("sign token: %v", err)
	}
	return input + "." + base64.RawURLEncoding.EncodeToString(sig)
}
