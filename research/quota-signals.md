# Upstream quota signals: Bifrost, Meridian, OpenCode Go

Researched 2026-09-26 against the source at these commits:
- Bifrost `maximhq/bifrost@dev` (f7e6dec)
- Meridian `rynfar/meridian` (8d4c88c)
- OpenCode `anomalyco/opencode@dev` (b471c2b, `packages/console`)

Links go to the source files. Line numbers are from those commits. Claims I did not check directly are marked **UNVERIFIED**.

## 1. Bifrost: does it know about upstream quota or rate limits?

**Mostly no.** It has no parser for `x-ratelimit-*` or `anthropic-ratelimit-*`. It does not store utilization or reset state, and it does not select keys based on upstream quota.

- The only header it reads is the retry hint, `retry-after-ms` / `Retry-After`. It reads it only on an error and saves it as `BifrostError.ExtraFields.RetryAfter`, clamped to 1s–5m. The file's own comment says reset headers are ignored on purpose: *"Rate-limit reset headers (x-ratelimit-reset-\*, anthropic-ratelimit-\*-reset) are not read"*. See [core/providers/utils/retryafter.go](https://github.com/maximhq/bifrost/blob/dev/core/providers/utils/retryafter.go).
- `KeyAttemptRecord.RetryAfter` stores that hint for each attempt. Its purpose is observability. See [core/schemas/bifrost.go ~L505-536](https://github.com/maximhq/bifrost/blob/dev/core/schemas/bifrost.go) and core/bifrost.go L6883.
- Failures are sorted into classes (`rate_limit_error`, a separate quota class, …) using status codes and body codes. Within a single request, these classes can rotate to another key. When every key fails, the result is `502 upstream_credentials_exhausted`. See [core/failureclass.go](https://github.com/maximhq/bifrost/blob/dev/core/failureclass.go).
- I found no persistent key cooldown or quota-aware key selection in core. **UNVERIFIED:** my search was only a grep for cooldown/RetryAfter consumers.
- Governance budgets and rate limits (on virtual keys, teams and customers) are separate. Bifrost imposes and tracks those itself, and they do not use upstream quota state.

## 2. Bifrost: does it keep provider response headers?

- **Yes, in memory for each request.** Providers call `ExtractProviderResponseHeaders`, which drops transport headers, credential headers, `date`, `server`, CORS and cookies. `x-ratelimit-*` and `anthropic-ratelimit-*` are **not** dropped. The result goes to:
  - `BifrostResponse.ExtraFields.ProviderResponseHeaders` (json `provider_response_headers`)
  - the context key `BifrostContextKeyProviderResponseHeaders`

  See [core/providers/utils/utils.go ~L930-1043](https://github.com/maximhq/bifrost/blob/dev/core/providers/utils/utils.go) and core/schemas/bifrost.go L402 and L1862.
- The HTTP transport sends these headers back to the client on normal inference routes. See [transports/bifrost-http/lib/responseheaders.go](https://github.com/maximhq/bifrost/blob/dev/transports/bifrost-http/lib/responseheaders.go) and handlers/inference.go L41.
- **Log store:** nothing in `framework/logstore` or `plugins/logging` references `ProviderResponseHeaders`, so the headers are not persisted.
- **`/anthropic_passthrough`** ([integrations/passthrough.go L32](https://github.com/maximhq/bifrost/blob/dev/transports/bifrost-http/integrations/passthrough.go)):
  - The Anthropic provider uses `ExtractPassthroughProviderResponseHeaders`, which applies the same filter but keeps content-type. It puts the headers in three places:
    - `BifrostPassthroughResponse.Headers`
    - `ExtraFields.ProviderResponseHeaders`
    - the context key

    See [core/providers/anthropic/anthropic.go ~L3171-3190, L3287](https://github.com/maximhq/bifrost/blob/dev/core/providers/anthropic/anthropic.go).
  - Non-stream and stream handlers copy `resp.Headers` onto the client response, except hop-by-hop and cookie headers. **So `anthropic-ratelimit-unified-*` would reach the client if the upstream sends it.** See [integrations/router.go ~L3528-3560, L3622-3665](https://github.com/maximhq/bifrost/blob/dev/transports/bifrost-http/integrations/router.go).
  - `Bifrost.Passthrough` goes through `handleRequest`, the normal plugin pipeline. The response is `BifrostResponse.PassthroughResponse`, which includes `.Headers`. For streams, the headers are on the `BifrostPassthroughResponse` of the first chunk. See core/bifrost.go L2979-3009.

## 3. Bifrost Go plugin API

Interfaces are in [core/schemas/plugin.go](https://github.com/maximhq/bifrost/blob/dev/core/schemas/plugin.go). The `.so` symbol lookup is in [framework/plugins/soloader.go](https://github.com/maximhq/bifrost/blob/dev/framework/plugins/soloader.go).

- **Hooks:**
  - Required: `Init(config any) error` (optional), `GetName`, `Cleanup`
  - HTTP transport: `HTTPTransportPreAuthHook`, `HTTPTransportPreHook`, `HTTPTransportPostHook`, `HTTPTransportStreamChunkHook`
  - LLM: `PreRequestHook`, `PreLLMHook` (legacy name `PreHook`), `PostLLMHook` (legacy name `PostHook`)
  - MCP: `PreMCPHook`, `PostMCPHook`, `PreMCPConnectionHook`, `PostMCPConnectionHook`
  - Observability: `Inject`
  - Config: `MarshalConfigForStorage`, `RedactConfig`
- **Reading headers in hooks:**
  - `PostLLMHook` receives `resp.ExtraFields.ProviderResponseHeaders`, and `resp.PassthroughResponse.Headers` for passthrough. It can also read them from the context key.
  - `HTTPTransportPostHook` receives `HTTPResponse{StatusCode, Headers, Body}` taken from the final fasthttp response, so it sees the headers as forwarded.
  - The interface doc says the transport post hook "is NOT called for streaming". However, middlewares.go (~L555-590) runs it through a deferred completer after the stream finishes, with headers captured. **UNVERIFIED** whether the headers are fully populated on that path.
  - `HTTPTransportStreamChunkHook` receives each chunk.
  - For streaming, the most reliable route is probably PostLLMHook on the first chunk or the context. **UNVERIFIED** at runtime.
- **Own HTTP routes or UI:** I found no route-registration or UI extension point for plugins. The only way to add behavior is to short-circuit in `HTTPTransportPreHook`, returning an `*HTTPResponse` for a path the plugin recognizes. That only works on paths that reach the transport middleware. **UNVERIFIED:** whether arbitrary unknown paths reach it or 404 first.
- **Persistence:** plugins get only `Init(config any)`. No config store, log store or DB handle is passed in, so a plugin has to bring its own storage (a file, SQLite or Redis).

## 4. Meridian (rynfar/meridian)

- **No `anthropic-ratelimit-*` headers are returned.** Meridian talks to Anthropic through the Claude Agent SDK subprocess and never sees the upstream HTTP headers. It uses the SDK's `rate_limit_event` as the structured replacement. See [src/proxy/limitDetection.ts ~L33](https://github.com/rynfar/meridian/blob/main/src/proxy/limitDetection.ts). My search of server.ts found no code that sets ratelimit response headers.
- **Where `/v1/usage/quota` gets its data** ([src/proxy/server.ts ~L8915](https://github.com/rynfar/meridian/blob/main/src/proxy/server.ts); `/v1/usage/quota/all` at ~L9052). It merges two sources:
  1. **OAuth usage API:** `GET https://api.anthropic.com/api/oauth/usage` with `Authorization: Bearer <oauth access token>` and `anthropic-beta: oauth-2025-04-20`.
     - Returns `five_hour`, `seven_day`, `seven_day_opus/sonnet/...` (each with `utilization` and `resets_at`), plus `limits[]` and `extra_usage`.
     - Fetched **on demand**, with a 30s cache per profile and shared in-flight requests. It is also force-refreshed when a profile hits exhaustion (`refinePriorityCooldown`, ~L1165). There is no background poller.
     - See [src/proxy/oauthUsage.ts](https://github.com/rynfar/meridian/blob/main/src/proxy/oauthUsage.ts).
  2. **SDK `rate_limit_event` store:** keeps the latest `SDKRateLimitInfo` for each `rateLimitType` per profile, which includes status, `resetsAt` (converted from seconds to ms), utilization and overage fields. See [src/proxy/rateLimitStore.ts](https://github.com/rynfar/meridian/blob/main/src/proxy/rateLimitStore.ts).

  OAuth values win for `utilization` and `resetsAt`. The SDK store supplies the overage details.
- **History:** none. Both sources keep only the latest value in memory, and the store's own comment says "State resets on proxy restart".
- There is no `representative-claim` field. The equivalent is `limitDetection` working out which bucket (`sdk_event` / `error_message` / `cached_usage`).

## 5. OpenCode Go

- The Go base URL is `https://opencode.ai/zen/go/v1` (`/chat/completions`, `/messages`, `/responses`), not `/zen/v1`. See the [docs](https://opencode.ai/docs/go/).
- **Chat responses carry no quota headers.** The Zen handler throws away every upstream header except `content-type` and `cache-control`. It only sets `retry-after` when it rejects a request as rate-limited or over the Go usage limit. See [packages/console/app/src/routes/zen/util/handler.ts ~L309-315, L505-515](https://github.com/anomalyco/opencode/blob/dev/packages/console/app/src/routes/zen/util/handler.ts).
- I also found no rolling/weekly/monthly percent in the response body. **UNVERIFIED:** I did not audit every body rewrite, and I did not send a live request.
- **Usage endpoint:** `GET https://opencode.ai/zen/go/v1/usage` with `Authorization: Bearer <Go API key>`. See [routes/zen/go/v1/usage.ts](https://github.com/anomalyco/opencode/blob/dev/packages/console/app/src/routes/zen/go/v1/usage.ts).
  - Response: `{"usage":{"rolling":{status,percent,resetsAt},"weekly":{…},"monthly":{…}}}`. `status` is `ok` or `rate-limited`, and `resetsAt` is ISO.
  - Returns 401 if the key is missing and 403 `EntitlementError` if the account has no Go subscription.
  - `~/cpa-quota-api-extension/providers.go` (`openCodeGoQuotaURL`, `fetchOpenCodeGoQuota`) calls this same endpoint. It uses windows of 5h, 7d and monthly, with dollar caps of $12/$30/$60. Those caps come from the docs' example model, and the actual cap depends on the model.
