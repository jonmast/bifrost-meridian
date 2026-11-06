package pocketid_test

import (
	"net/http"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/maximhq/bifrost/core/schemas"
)

var piTemplate = managedKey{name: "Pi template", value: "sk-bf-template-value", fields: map[string]any{
	"allow_all_providers": true,
	"team_id":             "team-1",
	"provider_configs": []any{
		map[string]any{
			"provider": "anthropic", "weight": 0.5, "allowed_models": []any{"*"}, "blacklisted_models": []any{},
			"allow_all_keys": true, "keys": []any{},
		},
		map[string]any{
			"provider": "opencode-go", "allowed_models": []any{"glm-5"}, "blacklisted_models": []any{"kimi"},
			"allow_all_keys": false, "keys": []any{map[string]any{"key_id": "key-uuid-1"}},
		},
	},
	"budgets": []any{map[string]any{"max_limit": 5}},
}}

// newAutoHarness auto-creates keys for client-p (Pi) and client-a (OpenCode),
// whose user-1 also has a mapping.
func newAutoHarness(t *testing.T, opts ...func(*harnessConfig)) *harness {
	t.Helper()
	return newHarness(t, append([]func(*harnessConfig){func(c *harnessConfig) {
		c.virtualKeys = append(defaultVirtualKeys(), piTemplate)
		c.usernames = map[string]string{"user-1": "alice", "user-5": "carol"}
		c.autoCreate = map[string]any{
			"template": piTemplate.name,
			"clients": []any{
				map[string]any{"client_id": "client-p", "name": "Pi"},
				map[string]any{"client_id": "client-a", "name": "OpenCode"},
			},
		}
	}}, opts...)...)
}

func asPi(c *tokenClaims) { c.ClientID = "client-p" }

// callFrom sends a Pi token for user-1, with tweaks, from machine; an empty
// machine sends no header.
func (h *harness) callFrom(machine string, tweaks ...func(*tokenClaims)) (*schemas.HTTPResponse, *schemas.HTTPRequest) {
	h.t.Helper()
	headers := map[string]string{"Authorization": "Bearer " + h.token(append([]func(*tokenClaims){asPi}, tweaks...)...)}
	if machine != "" {
		headers["X-Bifrost-Machine"] = machine
	}
	req := newRequest(headers)
	return h.call(req), req
}

func (h *harness) wantSwapped(resp *schemas.HTTPResponse, req *schemas.HTTPRequest) string {
	h.t.Helper()
	if resp != nil {
		h.t.Fatalf("response = %d %s, want nil", resp.StatusCode, resp.Body)
	}
	value := req.Headers["x-bf-vk"]
	if value == "" {
		h.t.Fatalf("x-bf-vk not set: %v", req.Headers)
	}
	return value
}

func createdNames(creates []createRequest) []string {
	names := make([]string, 0, len(creates))
	for _, c := range creates {
		name, _ := c.body["name"].(string)
		names = append(names, name)
	}
	return names
}

func TestAutoCreateMakesAKeyPerMachineFromTheTemplate(t *testing.T) {
	h := newAutoHarness(t)

	theseus := h.wantSwapped(h.callFrom("theseus"))
	creates := h.gateway.createsSeen()
	if len(creates) != 1 {
		t.Fatalf("creates = %d, want 1", len(creates))
	}
	body := creates[0].body
	if creates[0].token != testSetupToken {
		t.Fatalf("create setup token = %q, want the configured one", creates[0].token)
	}
	if body["name"] != "alice Pi theseus" {
		t.Fatalf("name = %v, want %q", body["name"], "alice Pi theseus")
	}
	if body["is_active"] != true || body["allow_all_providers"] != true || body["team_id"] != "team-1" {
		t.Fatalf("body = %v, want active, all providers and the template's team", body)
	}
	if desc, _ := body["description"].(string); !strings.Contains(desc, "user-1") || !strings.Contains(desc, "client-p") {
		t.Fatalf("description = %q, want the subject and client", desc)
	}
	wantConfigs := []any{
		map[string]any{"provider": "anthropic", "weight": 0.5, "allowed_models": []any{"*"}, "key_ids": []any{"*"}},
		map[string]any{"provider": "opencode-go", "allowed_models": []any{"glm-5"}, "blacklisted_models": []any{"kimi"}, "key_ids": []any{"key-uuid-1"}},
	}
	if !reflect.DeepEqual(body["provider_configs"], wantConfigs) {
		t.Fatalf("provider_configs = %v, want %v", body["provider_configs"], wantConfigs)
	}
	if _, ok := body["budgets"]; ok {
		t.Fatalf("budgets were copied: %v", body)
	}
	if theseus == piTemplate.value {
		t.Fatal("swapped in the template's own value")
	}

	if again := h.wantSwapped(h.callFrom("theseus")); again != theseus {
		t.Fatalf("second request x-bf-vk = %q, want %q", again, theseus)
	}
	erasmus := h.wantSwapped(h.callFrom("erasmus"))
	if erasmus == theseus {
		t.Fatal("two machines share one key")
	}
	if got := createdNames(h.gateway.createsSeen()); !reflect.DeepEqual(got, []string{"alice Pi theseus", "alice Pi erasmus"}) {
		t.Fatalf("created = %v", got)
	}

	var logged []string
	for _, line := range h.logLines() {
		if line["msg"] == "pocket-id: virtual key created" {
			logged = append(logged, line["virtual_key"].(string))
		}
	}
	if !reflect.DeepEqual(logged, []string{"alice Pi theseus", "alice Pi erasmus"}) {
		t.Fatalf("creation log lines = %v", logged)
	}
	assertLogsKeepSecrets(t, h, theseus, erasmus)
}

func TestAutoCreateWithoutAMachineNamesTheUserAndClient(t *testing.T) {
	h := newAutoHarness(t)
	h.wantSwapped(h.callFrom(""))
	if got := createdNames(h.gateway.createsSeen()); !reflect.DeepEqual(got, []string{"alice Pi"}) {
		t.Fatalf("created = %v, want [alice Pi]", got)
	}
}

func TestAutoCreateUsesAnExistingKey(t *testing.T) {
	existing := managedKey{name: "alice Pi theseus", value: "sk-bf-existing"}
	h := newAutoHarness(t, func(c *harnessConfig) { c.virtualKeys = append(c.virtualKeys, existing) })

	if got := h.wantSwapped(h.callFrom("theseus")); got != existing.value {
		t.Fatalf("x-bf-vk = %q, want %q", got, existing.value)
	}
	if n := len(h.gateway.createsSeen()); n != 0 {
		t.Fatalf("creates = %d, want 0", n)
	}
}

func TestAutoCreateLeavesADeactivatedKeyAlone(t *testing.T) {
	h := newAutoHarness(t, func(c *harnessConfig) {
		c.virtualKeys = append(c.virtualKeys, managedKey{name: "alice Pi theseus", value: "sk-bf-off", inactive: true})
	})

	resp, _ := h.callFrom("theseus")
	if resp == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("response = %+v, want 403", resp)
	}
	if n := len(h.gateway.createsSeen()); n != 0 {
		t.Fatalf("creates = %d, want 0", n)
	}
}

func TestMachineNameIsLowercased(t *testing.T) {
	h := newAutoHarness(t)
	h.wantSwapped(h.callFrom("  Theseus "))
	if got := createdNames(h.gateway.createsSeen()); !reflect.DeepEqual(got, []string{"alice Pi theseus"}) {
		t.Fatalf("created = %v", got)
	}
}

func TestInvalidMachineNameIsABadRequest(t *testing.T) {
	for _, machine := range []string{"the seus", "-theseus", "theseus-", "theseus.lan", "th\u00e9seus", strings.Repeat("a", 64)} {
		t.Run(machine, func(t *testing.T) {
			h := newAutoHarness(t)
			resp, req := h.callFrom(machine)
			if resp == nil || resp.StatusCode != http.StatusBadRequest {
				t.Fatalf("response = %+v, want 400", resp)
			}
			body := decodeErrorBody(t, resp)
			if body.Error.Type != "invalid_request_error" || !strings.Contains(body.Error.Message, "x-bifrost-machine") {
				t.Fatalf("error = %+v", body.Error)
			}
			if n := len(h.gateway.requestsSeen()); n != 0 {
				t.Fatalf("management API calls = %d, want 0", n)
			}
			if n := h.issuer.userinfoRequests.Load(); n != 0 {
				t.Fatalf("userinfo requests = %d, want 0", n)
			}
			if _, ok := req.Headers["x-bf-vk"]; ok {
				t.Fatalf("x-bf-vk was set on a rejected request")
			}
		})
	}
}

func TestMachineHeaderIsIgnoredForAMappedUser(t *testing.T) {
	h := newAutoHarness(t)
	req := newRequest(map[string]string{"Authorization": "Bearer " + h.token(), "X-Bifrost-Machine": "not a label"})

	if resp := h.call(req); resp != nil {
		t.Fatalf("response = %d %s, want nil", resp.StatusCode, resp.Body)
	}
	if got := req.Headers["x-bf-vk"]; got != teamA.value {
		t.Fatalf("x-bf-vk = %q, want the mapped %q", got, teamA.value)
	}
	if n := h.issuer.userinfoRequests.Load(); n != 0 {
		t.Fatalf("userinfo requests = %d, want 0", n)
	}
	if n := len(h.gateway.createsSeen()); n != 0 {
		t.Fatalf("creates = %d, want 0", n)
	}
}

func TestUnmappedUserOfAMappedClientIsAutoCreated(t *testing.T) {
	h := newAutoHarness(t)
	req := newRequest(map[string]string{
		"Authorization":     "Bearer " + h.token(func(c *tokenClaims) { c.Subject = "user-5" }),
		"X-Bifrost-Machine": "diogenes",
	})
	h.wantSwapped(h.call(req), req)
	if got := createdNames(h.gateway.createsSeen()); !reflect.DeepEqual(got, []string{"carol OpenCode diogenes"}) {
		t.Fatalf("created = %v", got)
	}
}

func TestMachineLimitCountsTheUsersKeysForTheClient(t *testing.T) {
	limited := func(max int) func(*harnessConfig) {
		return func(c *harnessConfig) {
			c.autoCreate["max_machines"] = max
			c.virtualKeys = append(c.virtualKeys,
				managedKey{name: "alice Pi", value: "sk-bf-1"},
				managedKey{name: "alice Pi erasmus", value: "sk-bf-2", inactive: true},
				// Neither counts: another client, and another user.
				managedKey{name: "alice Pine diogenes", value: "sk-bf-3"},
				managedKey{name: "bob Pi diogenes", value: "sk-bf-4"},
			)
		}
	}

	h := newAutoHarness(t, limited(2))
	resp, _ := h.callFrom("theseus")
	if resp == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("response = %+v, want 403", resp)
	}
	if got := decodeErrorBody(t, resp).Error.Message; !strings.Contains(got, "limit") {
		t.Fatalf("message = %q, want it to name the limit", got)
	}
	if got := h.rejectionReasons(); !reflect.DeepEqual(got, []string{"machine limit reached"}) {
		t.Fatalf("reasons = %v", got)
	}
	if n := len(h.gateway.createsSeen()); n != 0 {
		t.Fatalf("creates = %d, want 0", n)
	}

	h = newAutoHarness(t, limited(3))
	h.wantSwapped(h.callFrom("theseus"))
}

func TestMissingTemplateIsUnavailable(t *testing.T) {
	h := newAutoHarness(t, func(c *harnessConfig) { c.autoCreate["template"] = "no such template" })

	resp, _ := h.callFrom("theseus")
	if resp == nil || resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("response = %+v, want 503", resp)
	}
	if reasons := h.rejectionReasons(); len(reasons) != 1 || !strings.Contains(reasons[0], `template virtual key "no such template" not found`) {
		t.Fatalf("reasons = %v", reasons)
	}
	if n := len(h.gateway.createsSeen()); n != 0 {
		t.Fatalf("creates = %d, want 0", n)
	}
}

func TestCreateFailureIsUnavailable(t *testing.T) {
	h := newAutoHarness(t)
	h.gateway.setCreateStatus(http.StatusInternalServerError)

	resp, _ := h.callFrom("theseus")
	if resp == nil || resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("response = %+v, want 503", resp)
	}
}

func TestCreateConflictUsesTheKeyCreatedElsewhere(t *testing.T) {
	h := newAutoHarness(t)
	raced := managedKey{name: "alice Pi theseus", value: "sk-bf-raced"}
	h.gateway.mu.Lock()
	h.gateway.raced = &raced
	h.gateway.mu.Unlock()
	h.gateway.setCreateStatus(http.StatusConflict)

	if got := h.wantSwapped(h.callFrom("theseus")); got != raced.value {
		t.Fatalf("x-bf-vk = %q, want %q", got, raced.value)
	}
}

func TestConcurrentFirstRequestsCreateOnce(t *testing.T) {
	h := newAutoHarness(t)

	var wg sync.WaitGroup
	values := make([]string, 10)
	for i := range values {
		wg.Add(1)
		go func() {
			defer wg.Done()
			req := newRequest(map[string]string{"Authorization": "Bearer " + h.token(asPi), "X-Bifrost-Machine": "theseus"})
			if resp := h.call(req); resp == nil {
				values[i] = req.Headers["x-bf-vk"]
			}
		}()
	}
	wg.Wait()

	if n := len(h.gateway.createsSeen()); n != 1 {
		t.Fatalf("creates = %d, want 1", n)
	}
	for i, value := range values {
		if value == "" || value != values[0] {
			t.Fatalf("request %d got %q, want %q", i, value, values[0])
		}
	}
}

func TestUsernameIsLookedUpOncePerSubjectWithTheRequestsToken(t *testing.T) {
	h := newAutoHarness(t)
	first := h.token(asPi)
	req := newRequest(map[string]string{"Authorization": "Bearer " + first, "X-Bifrost-Machine": "theseus"})
	h.wantSwapped(h.call(req), req)
	h.wantSwapped(h.callFrom("erasmus"))

	if n := h.issuer.userinfoRequests.Load(); n != 1 {
		t.Fatalf("userinfo requests = %d, want 1", n)
	}
	h.issuer.mu.Lock()
	tokens := append([]string(nil), h.issuer.userinfoTokens...)
	h.issuer.mu.Unlock()
	if !reflect.DeepEqual(tokens, []string{first}) {
		t.Fatal("userinfo was not called with the first request's token")
	}
}

func TestUsernameFallsBackToTheSubject(t *testing.T) {
	h := newAutoHarness(t)
	h.wantSwapped(h.callFrom("theseus", func(c *tokenClaims) { c.Subject = "user-7" }))
	if got := createdNames(h.gateway.createsSeen()); !reflect.DeepEqual(got, []string{"user-7 Pi theseus"}) {
		t.Fatalf("created = %v", got)
	}
}

func TestUserinfoFailureIsUnavailable(t *testing.T) {
	h := newAutoHarness(t)
	h.issuer.mu.Lock()
	h.issuer.userinfoStatus = http.StatusInternalServerError
	h.issuer.mu.Unlock()

	resp, _ := h.callFrom("theseus")
	if resp == nil || resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("response = %+v, want 503", resp)
	}
	if n := len(h.gateway.createsSeen()); n != 0 {
		t.Fatalf("creates = %d, want 0", n)
	}
}

func TestClientInNeitherMappingsNorAutoCreateIsRejected(t *testing.T) {
	h := newAutoHarness(t)
	resp, _ := h.callFrom("theseus", func(c *tokenClaims) { c.ClientID = "client-z" })
	if resp == nil || resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("response = %+v, want 401", resp)
	}
}
