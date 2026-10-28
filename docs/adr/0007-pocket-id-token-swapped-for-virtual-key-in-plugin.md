# Pocket ID tokens are swapped for Virtual Keys in a Gateway Plugin

Clients sign in with Pocket ID instead of pasting a Virtual Key, but Bifrost OSS accepts only Virtual Keys on inference requests. So clients send Pocket ID's short-lived access token in their SDK's native credential header (`Authorization: Bearer` or `x-api-key`), and the `pocket-id` Plugin swaps it for a Virtual Key before Bifrost authenticates the request. The Plugin checks the token against Pocket ID's JWKS, the issuer and the Gateway's API resource as audience, then maps the token's `(sub, client_id)` to a Virtual Key name in site values. It resolves that name to the key's value through the Gateway's own management API with the setup token the Gateway already has, sets `x-bf-vk` and blanks the token headers. Bifrost then authenticates, logs and governs the request exactly as it does for a pasted key. Every request is still attributed to a Virtual Key per user and client, keys stay in the Gateway's database, created in the dashboard, and pasted keys keep working.

The Plugin runs in Bifrost's pre-auth phase (`HTTPTransportPreAuthHook`), the seam Bifrost provides for supplying credentials: a hook's header changes are applied before authentication, any non-empty `x-bf-vk` is accepted, and a hook can answer the request itself, so an invalid token gets a 401 before Bifrost's own checks.

## Considered Options

- **Sextant as a key issuer** (clients trade the token for a Virtual Key at Sextant, then send the key): rejected. Sextant would have to read Virtual Key values and serve them on an open route, which widens the **Telemetry Hub** beyond history and joins and breaks ADR 0006's rule that the open Ingress carries only token counts and timings. Clients would also hold a long-lived key again.
- **A Plugin as a key issuer** (a token-exchange endpoint in the Gateway): rejected. Plugins can't register routes; they can only act on requests to the routes Bifrost already serves.
- **Bifrost Enterprise SSO:** rejected. Identity-provider tokens on inference requests are Enterprise-only, and the Gateway runs OSS.

## Consequences

- Removing a user from the Pocket ID group ends their access at their next token refresh, so within the access-token lifetime (60 minutes by default). Deactivating or deleting a mapped Virtual Key cuts off that client at once.
- Onboarding a user takes three steps: add them to the Pocket ID group, create a Virtual Key per client in the dashboard, and add the mappings to site values.
- The Plugin caches Virtual Key values by name and learns that a key changed from Bifrost's refusal (a delete or deactivate) or from governance's resolved name (a rename), so the first request after a change is answered by Bifrost and the next by the Plugin.
- The Plugin depends on where Bifrost runs the pre-auth phase, on how authentication reads `x-bf-vk`, on the response-headers hook seeing that `x-bf-vk` with Bifrost's status, and on the LLM post-hook seeing `x-bf-vk` and the name governance resolved it to. The e2e test pins all of them, so an upgrade that changes any of them fails CI.
- No new Secret: the Plugin reads the Gateway's `BIFROST_SETUP_TOKEN`. Like Sextant, it relies on dashboard auth staying off. Once it's on, Bifrost stops accepting the setup token and every swap gets a 503.
- With the Plugin on, any JWT in `Authorization: Bearer` or `x-api-key` must be a Pocket ID token. A client can't pass its own JWT-shaped provider credential through the Gateway, such as a ChatGPT token on `/chatgpt_passthrough`.
- The inference Ingress stays without forward-auth, because the Gateway checks the token and command-line clients never need a browser cookie.
