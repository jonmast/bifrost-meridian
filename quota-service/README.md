# Sextant

The Telemetry Hub (ADR 0005), formerly the Quota Service; the directory, binary and image keep the old name for now. It polls Claude **Quota** from Anthropic (`GET /api/oauth/usage`, windows `5h`, `7d`, and the optional per-model `7d_fable`) with the **Claude Login** it holds (ADR 0009), OpenCode Go **Quota** from opencode.ai (`GET /zen/go/v1/usage`, windows `rolling`, `weekly`, `monthly`), and Copilot **Quota** from GitHub (`GET /copilot_internal/user`, window `premium`), stores one sample per window in Postgres, and serves it. It also copies the Gateway's request logs and Meridian's per-request telemetry and `cache_miss` alerts (identifiers, timings and token counts, never content), joins them per request, and serves them as Sessions and daily usage totals. Each source polls on its own schedule and fails independently. A separate Go module, outside the Plugin `go.work`; run Go commands here with `GOWORK=off`.

```sh
quota-service serve
quota-service import-cpa --sqlite <file> --dsn <postgres> [--tz <zone>]   # one-shot CPA seed; see docs/runbooks/import-cpa.md
```

## Config (env)

| Var | Default | |
|---|---|---|
| `DATABASE_URL` | required | Postgres DSN. Migrations run at startup; pool max 3. |
| `MERIDIAN_URL` | `http://meridian:3456` | The chart sets `http://anthropic-upstream:3456`, so it reads Meridian or Blood Meridian, whichever serves the Gateway. |
| `MERIDIAN_API_KEY` | empty | Sent as `x-api-key`. Meridian requires it on `/telemetry/*`. |
| `CLAUDE_API_URL` | `https://api.anthropic.com` | Anthropic's OAuth usage and profile endpoints. |
| `CLAUDE_OAUTH_TOKEN_URL` | `https://platform.claude.com/v1/oauth/token` | Where the Claude Login is signed in and renewed. |
| `CLAUDE_LOGIN_WARN` | `72h` | Go duration. How long before the Claude Login expires `/v1/quota` starts warning. |
| `PUBLIC_URL` | empty | Sextant as a browser reaches it (absolute http(s) URL). Warnings and errors link to its `/claude/login` page; empty names the path only. |
| `MERIDIAN_TELEMETRY_POLL_INTERVAL` | `30s` | Keep it short enough that Meridian's ring buffers don't overflow between polls. |
| `OPENCODE_GO_URL` | `https://opencode.ai` | |
| `OPENCODE_GO_API_KEY` | empty | Sent as `Authorization: Bearer`. The Go key from `bifrost-secrets`, the same one Bifrost's `opencode-go` provider uses. |
| `BIFROST_URL` | empty | The Gateway whose request logs are copied. Empty turns the Gateway source off. |
| `BIFROST_SETUP_TOKEN` | empty | Sent as `X-Bifrost-Setup-Token`; Bifrost requires it on `/api/*` while dashboard auth is off. The chart fills it from `bifrost-setup-token`, the Secret the Gateway's own `setup_token` comes from. |
| `POLL_INTERVAL` | `5m` | Go duration. Default for every Upstream. |
| `CLAUDE_POLL_INTERVAL` | `POLL_INTERVAL` | |
| `OPENCODE_GO_POLL_INTERVAL` | `POLL_INTERVAL` | |
| `COPILOT_URL` | `https://api.github.com` | GitHub's Copilot account endpoint. |
| `COPILOT_TOKEN` | empty | Sent as `Authorization: Bearer`. A `ghu_` Copilot CLI sign-in token or a PAT with **Copilot Requests**. Empty turns the copilot Upstream off; it's the same value as the Gateway's `github-copilot` provider token. |
| `COPILOT_POLL_INTERVAL` | `POLL_INTERVAL` | |
| `BIFROST_DASHBOARD_URL` | empty | Bifrost's dashboard as a browser reaches it (absolute http(s) URL). The session cache UI links each request to its log there; empty means no links. |
| `BIFROST_POLL_INTERVAL` | `30s` | |
| `LISTEN_ADDR` | `:8080` | |
| `TZ` | `America/New_York` (image) | |

## Polling

Each Upstream is polled at startup, then every its own interval (above). A poll is *complete* when every one of the Upstream's windows has a utilization, *degraded* when some do and some don't (a window whose utilization is `null` counts as missing, even with a reset time), and *failed* when none do or the request fails. Copilot has one window, `premium` (GitHub's `premium_interactions` snapshot); its `percent_remaining` is inverted to utilization and its top-level `quota_reset_date_utc` (or `quota_reset_date`) is the reset. `chat` and `completions` are unlimited and are not stored. The endpoint and its editor User-Agent are what GitHub's own Copilot clients use, not a published API. Claude's `5h` and `7d` are the usage response's `five_hour` and `seven_day` (`utilization` is already a percentage). `7d_fable` is the `limits` entry of kind `weekly_scoped` whose model is named Fable. It is optional: only some plans and models have per-model limits, so its absence (or a `null` percent) is never missing and never named in `last_error`. `5h` is optional too when `7d` is present, because some plans (Ultra) have no five-hour limit. A poll is complete when it has `7d`, degraded when it has `5h` but not `7d`, and failed when it has neither; a poll with `7d_fable` but neither `5h` nor `7d` fails and stores nothing, `7d_fable` included. Other per-model limits and buckets (e.g. `seven_day_opus`) are ignored. A complete poll stores every window and clears `last_error`; a degraded one stores the windows it has and sets `last_error` to name the missing ones; a failed one stores nothing and sets `last_error`. After a failed scheduled poll the next one waits twice as long per consecutive failure (capped at 30 min); a complete or degraded poll restores the interval; the same backoff applies to the Gateway source. Samples and requests older than 35 days are pruned at startup and then daily.

The Gateway source reads Bifrost's `GET /api/logs` oldest first, 1000 per page, from a cursor stored in Postgres (the first poll reads the last 35 days). The cursor moves to the newest log read, or to the oldest one still `processing` (less than an hour old) so its token counts are read once it completes. Each poll starts 2 minutes before the cursor, because Bifrost stamps a log with its request's start time but writes it a little later. Logs are upserted by ID, which is the client's `x-request-id`. Sextant keeps the ID, start time, status, provider, model, latency, Session, parent Session (metadata `parent-session-id`, dropped if it names the Session itself) and token counts.

The Meridian source reads `GET /telemetry/requests?hops=1` and `GET /telemetry/logs` (both newest first, at most 500, `since` inclusive in epoch ms) from a cursor per endpoint: the timestamp of the newest entry the last poll read. Meridian keeps both in ring buffers (in memory by default: 1000 requests and 500 log entries, lost on restart) and appends to them in completion order, stamping each entry with when it completed or was logged. So while the cursor's own entry still comes back, nothing between polls was lost; when it doesn't, Meridian's buffer overflowed or Meridian restarted, and the poll is degraded with a `last_error` naming the time span that may be missing (if nothing came back at all, Meridian restarted with an empty buffer and the cursor starts over). Rows are upserted by `requestId`, which is the client's `x-request-id`, so they join the Gateway's log for the same request; one that arrives first waits in `requests` without Gateway columns, outside any Session. A request Meridian routed across profiles has one row per hop; the last route attempt, the one that answered, is kept. Sextant keeps the completion time, adapter, request source, model, mode, resume and passthrough flags, lineage type, Claude Code's own session ID, status, error, profile, route kind, queue wait, TTFB, upstream and total duration, and Meridian's token counts and cache hit rate. The logs are read unfiltered, so the cursor's entry can be found whatever its category, but only `cache_miss` alerts (`category: "token"`, message `<requestId> cache_miss: <detail>`) are stored: their time, level and detail. A failing Meridian telemetry poll never touches `/v1/quota`'s `last_error`.

Blood Meridian (ADR 0010) serves the same endpoints and shapes, with the same ring sizes. Its Claude Code session ID stays the same across a Session's turns, where Meridian's changed every turn, so more `cache_miss` alerts are `error` rather than `warn`. Its adapter for Hermes and other unrecognised clients is `generic`, not `opencode`.

### The Claude Login

Sextant holds one Claude Login (table `claude_login`) and is its only holder (ADR 0009). Before a poll, an access token within 10 minutes of its expiry is renewed at the OAuth token endpoint with the refresh token. A token the usage endpoint rejects with 401 is renewed once and the call retried. Each renewal locks the row until the rotated pair is stored, so a second Sextant during a rollout waits and uses the renewed token instead of spending the old refresh token. The refresh token's own expiry (`refresh_expires_at`) is fixed at sign-in and never moves, so the Login has to be signed in again before it ([runbook](../docs/runbooks/claude-login.md)). Without a Login, or when renewing fails, the `claude` poll fails with a `last_error` naming the sign-in page. Tokens never appear in a response or a log.

## API

- `GET /v1/quota`: latest sample per Upstream and window, and for `claude`, once a Login is stored, `login_expires_at` (its refresh token's expiry, if Anthropic gave one) and, from `CLAUDE_LOGIN_WARN` before it, `warning`: `Claude Login expires <time in TZ>; sign in at <PUBLIC_URL>/claude/login` (`expired` once past it). Both are left out otherwise. The warning's text changes only when the situation does, so clients announce each one once. `utilization` is a percentage (0–100); `stale` is true once `fetched_at` is older than 3× that Upstream's poll interval; `last_error` is why the Upstream's most recent poll failed or was degraded (in memory, so a restart clears it), or `null` after a complete poll. A degraded Upstream shows the windows it returned alongside a non-null `last_error`; windows it didn't return keep their last stored sample, if any. Upstreams are `claude` and `opencode-go`, and `copilot` when `COPILOT_TOKEN` is set.

  ```json
  {"upstreams": {"claude": {"last_error": null, "windows": {
    "5h": {"utilization": 42, "resets_at": "…", "fetched_at": "…", "stale": false,
           "projected_exhaustion": null, "verdict": "on_track", "confidence": "low",
           "elapsed_fraction": 0.5, "expected_fraction": 0.5, "projected_used_percent": 80.18,
           "naive_projected_percent": 84, "basis": "uniform", "window_seconds": 18000}}}}}
  ```

  Projection (ported from CPA): `verdict` is `will_exhaust` above 100% projected at reset, `tight` from 90%, else `on_track`; `projected_exhaustion` is when 100% is reached before `resets_at`, else `null`. The projection scales current utilization by a weekday/weekend × hour rate profile built at query time from the last 35 days of that window's samples (rises between consecutive samples; a drop or a changed `resets_at` is a reset, and only the post-reset level counts). Under 20 samples the profile is flat (clock ratio) and `confidence` is `low`; otherwise it is `low`, `medium` from 7 distinct days, `high` from 21. Day and hour follow `TZ`. The pace is damped as if the cycle had begun with 0.05 of `expected_fraction` spent idle: `projected_used_percent` is `used + (1 − expected) · used / (expected + 0.05)`, so early in a cycle the projection is at most about 21× the level (10% in the first 3 minutes of a `5h` window projects to 175%), and the damping fades as the cycle fills. When `expected_fraction` is 0 the projection is the level itself. `projected_exhaustion` follows the same pace. `elapsed_fraction` is wall-clock progress through the cycle (0–1); `expected_fraction` is the profile's progress through it (0–1), equal to `elapsed_fraction` when `basis` is `uniform` (under 20 samples, or a profile with nothing to integrate over the cycle) rather than `profile`; `projected_used_percent` is the utilization projected at reset that `verdict` is based on, and `naive_projected_percent` the undamped clock-ratio projection, for comparison. `window_seconds` is the cycle's length: fixed for `5h`, `7d`, `7d_fable` and `weekly`, and for `monthly` and `premium` the current cycle's (`resets_at` minus one calendar month). Field names match CPA's `windowProjection`. Windows without a fixed cycle (`rolling`) or `resets_at` get `null` for all of these fields.

  Seed: `import-cpa` stores one weekday/weekend × hour shape per Upstream from CPA Manager Plus's `usage_events` (successful requests, weighted by uncached input + output + reasoning tokens, bucketed in `--tz` or `TZ`; normalized to 1 per day type), used for all of that Upstream's windows. The profile becomes `w·seed + (1−w)·native` (native also normalized per day type), with `w = max(0, 1 − native_distinct_days/21)`. While `w > 0` the window carries `"seeded": true`, the seed's `source_days` add to the distinct days for confidence, and confidence is capped at `medium`; afterwards `seeded` is omitted.
- `POST /v1/quota/refresh[?upstream=]`: polls all Upstreams (or the named one; unknown → 404) now and returns the `GET /v1/quota` body plus `fresh`. Concurrent calls share one in-flight poll. An Upstream polled less than 30 s ago isn't polled again; the latest data comes back with `fresh: false`. `fresh` is true only if every targeted Upstream was just polled completely; a degraded poll isn't fresh. A refresh bypasses backoff; a complete or degraded one resets the Upstream's schedule to one interval later, a failed one leaves it unchanged.
- `GET /v1/quota/history?upstream=&window=&since=`: raw samples, oldest first, as `{"samples": [{"upstream", "window", "observed_at", "utilization", "resets_at"}]}`. Every filter is optional; `since` is RFC 3339 (inclusive).
- `GET /v1/sessions[?limit=]`: the most recently active Sessions (default 100, at most 1000), newest first, plus `sources`: each telemetry source's `last_error`.

  ```json
  {"sessions": [{"session_id": "ses_…", "parent_session_id": "ses_…", "request_count": 12,
    "cache_miss_alerts": 1, "last_model": "…", "last_seen": "…", "cache_hit_rate": 0.93,
    "cache_expiry": {"expires_at": "…", "ttl_seconds": 3600, "ttl_source": "write", "expired": false}}],
   "sources": {"meridian": {"last_error": null}, "bifrost": {"last_error": null}}}
  ```

  `cache_miss_alerts` counts the Session's requests that Meridian raised a `cache_miss` alert on.
- `GET /v1/sessions/{id}`: one Session's requests, oldest first, each with `at`, `request_id`, `model`, `input_tokens` (uncached), `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `cache_write_5m_tokens`, `cache_write_1h_tokens`, `context_tokens`, `latency_ms`, `classification`, `miss_cause` (Cache Misses only), `meridian` (Meridian's side of the request, or `null` if it hasn't been copied: `at` (completion), `adapter`, `request_source`, `model`, `mode`, `is_resume`, `is_passthrough`, `lineage_type`, `sdk_session_id`, `status`, `error`, `profile_id`, `route_kind`, `queue_wait_ms`, `ttfb_ms`, `upstream_duration_ms`, `total_duration_ms`, `input_tokens` (uncached, as Anthropic counts it), `output_tokens`, `cache_read_tokens`, `cache_creation_tokens`, `cache_hit_rate`) and `cache_miss_alert` (`{at, level, detail}` or `null`), plus the Session's `parent_session_id`, `children` (the Sessions it spawned, in start order), `cache_hit_rate` and `cache_expiry`. 404 if no request is recorded for it.

  Session rules (ported from CPA's session cache, and computed on read, never stored): a Session is its completed (`success`) requests, ordered by start time; requests in progress and failed ones are left out. The Gateway logs a passthrough stream that Meridian failed (a 429, say) as a `success` with no tokens, so a request with a Meridian status of 400 or more is `failed`: `/v1/sessions/{id}` lists it, but it's skipped for everything below (each other request is classified against the last one that wasn't failed), and `/v1/sessions` and `/v1/cache/{id}` leave it out. A request is a **Cache Miss** (`miss`) if its cache reads are lower than the previous request's cache reads plus cache writes, a `hit` otherwise, and the first request is `neutral`. A Cache Miss's **Miss Cause** is the first that fits: `model_switch` (a different model from the previous request), `compaction` (context tokens below half the previous request's), `expired` (it started after the previous request's Cache Expiry, worked out as for `cache_expiry` below; never with an unknown TTL), else `unknown`. `cache_hit_rate` is Σ cache reads ÷ Σ context tokens (input + cache reads + cache writes, which is Bifrost's `prompt_tokens`). `cache_expiry` comes from the newest request: `none` if it used no cache. Otherwise the TTL is the one that request wrote at (`write`: 1h if it wrote any 1h tokens, else 5m), or, for a request that only read, the TTL of the Session's last write (`inherited`), and `expires_at` is when its response finished (start + latency) plus that TTL. With no write that has a known TTL, it's `unknown` and `expires_at` is `null`. Subagent Sessions are linked through `parent_session_id` and `children`, never folded into their parent.
- `GET /v1/cache/{id}`: one Session's `cache_expiry` and its newest request as `last_request`: `at`, `ended_at` (start + latency), `classification`, `miss_cause` (Cache Misses only) and `cache_write_tokens`, by the Session rules above. 404 if no request is recorded for it. Served without auth for Clients (ADR 0006), unlike `/v1/sessions`, so it carries nothing else: no other Session, request IDs, models or Meridian telemetry.

  ```json
  {"cache_expiry": {"expires_at": "…", "ttl_seconds": 3600, "ttl_source": "write", "expired": false},
   "last_request": {"at": "…", "ended_at": "…", "classification": "miss", "miss_cause": "expired", "cache_write_tokens": 84000}}
  ```
- `GET /v1/usage/summary[?since=]`: totals over every Gateway request (all Upstreams together) that started at or after `since` (RFC 3339, inclusive; invalid → 400). Without `since`, it's the start of today in `TZ`; a client wanting its own local day passes its own midnight. Only requests the Gateway logged count: one Meridian reported first is left out until the Gateway's log is copied.

  ```json
  {"since": "…", "generated_at": "…",
   "totals": {"calls": 412, "failures": 3, "total_tokens": 9120000, "input_tokens": 9000000,
              "cache_read_tokens": 8100000, "cache_write_tokens": 600000, "output_tokens": 120000},
   "last_30m": {"rpm": 1.2, "tpm": 26000},
   "top_models": [{"model": "…", "calls": 300, "tokens": 7000000, "input_tokens": 6900000, "cache_read_tokens": 6200000}],
   "sources": {"bifrost": {"last_error": null}}}
  ```

  `calls` counts completed requests (`success` or `error`); requests still `processing` are left out. `failures` counts the `error` ones, and the ones Meridian failed (a Meridian status of 400 or more) though the Gateway logged them as `success`. `input_tokens` is the whole prompt side, Bifrost's `prompt_tokens`: uncached input plus cache reads plus cache writes, so the cache hit rate is `cache_read_tokens / input_tokens`. `total_tokens` is `input_tokens + output_tokens`. `last_30m` is completed requests and their tokens per minute over the 30 minutes before now, whatever `since` is. `top_models` is the (at most) 3 models with the most calls since `since`, ties broken by tokens (`input_tokens + output_tokens`), each with its own `input_tokens` and `cache_read_tokens` for a per-model cache hit rate. No cost: Sextant doesn't store it. `sources.bifrost.last_error` is the Gateway source's, as in `/v1/sessions`, or says the source is off when `BIFROST_URL` is empty, so a client can tell a quiet day from a broken copy. Served without auth, like `/v1/quota`: it holds only counts and model names, never content or Session IDs.
- `GET /`: the session cache UI, ported from CPA's session-cache panel. It's one self-contained HTML page (no build step, no external assets, a strict CSP) that reads `/v1/sessions` from its own origin and sends no credentials, since the ingress puts it behind forward auth. It shows the Sessions list with cache hit rate and a live expiry countdown (green Warm, amber Cooling in the last tenth of the TTL, red Cold), a warning while a telemetry source has a `last_error`, and a link to the Claude Login page, with a banner while there is no Claude Login, it carries a `warning`, or Claude polls are failing. A Session's page has one bar per request (height = context tokens; green hit, red Cache Miss, grey first request, amber failed; a miss's Miss Cause in its tooltip and breakdown), a dot above each bar Meridian raised a `cache_miss` alert on (and the count in the list), the clicked bar's breakdown, Meridian's side included, with a link to its log in Bifrost's dashboard (`/workspace/logs?selected_log=<request ID>`, when `BIFROST_DASHBOARD_URL` is set), and links to its parent and subagent Sessions.
- `GET /claude/login`: the Claude Login page, self-contained like the session cache UI and behind the same forward auth. It shows the stored Login (account, sign-in time, expiry, access token renewal), any `warning` and the last Claude poll's `last_error`, links back to the session cache UI, and signs in again with Anthropic's manual-code flow: **Start sign-in** opens Claude's page, whose code is pasted back.
  - `GET /claude/login/status`: that status as JSON (`signed_in`, `account`, `signed_in_at`, `refreshed_at`, `access_expires_at`, `expires_at`, `warning`, `last_error`), never the tokens.
  - `POST /claude/login/start`: begins a sign-in (PKCE, held in memory for 15 minutes) and returns `{"authorize_url": …}`.
  - `POST /claude/login/finish` `{"code": "<code>#<state>"}` (the whole callback URL works too): exchanges the code, replaces the stored Login, polls Claude Quota at once, and returns the status. An unknown, used or expired state is 400.

  Both POSTs require `Content-Type: application/json` and, when the browser sends `Origin`, one on Sextant's own host, so no other site can drive them through a signed-in browser.
- `GET /healthz`: 200 when the process is up and the database is reachable, else 503.

## Tests

`scripts/check.sh quota` (from the repo root) runs `go vet` and `go test ./...` with `GOWORK=off`. The tests run the service in-process against a Postgres testcontainer and stub Anthropic (usage, profile and OAuth token endpoints), Meridian telemetry, opencode.ai and Bifrost servers, driving only HTTP. The script finds a rootless Podman socket on its own. To run a single test by hand, from this directory:

```sh
GOWORK=off go test ./internal/quota/ -run TestFable -count=1
# with rootless Podman, also: DOCKER_HOST=unix://$XDG_RUNTIME_DIR/podman/podman.sock TESTCONTAINERS_RYUK_DISABLED=true
```
