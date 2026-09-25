# CPA parity inventory

Research for [#4](https://github.com/jonmast/bifrost-meridian/issues/4), part of map [#1](https://github.com/jonmast/bifrost-meridian/issues/1).
This is an inventory, not a decision; [#11](https://github.com/jonmast/bifrost-meridian/issues/11) owns the parity decisions.

## Question

What does the current CPA (CLIProxyAPI) deployment give its clients today? For each capability, what are the candidate homes (Bifrost built-in, Meridian built-in, new Plugin, drop), and which clients (OpenCode, Pi) depend on it?

## Sources

- `~/k8s-conf/apps/cliproxyapi/` — `release.yaml` (HelmRelease), `schedule.yaml` (k8up backup), `config.sops.yaml`. The config is a single SOPS-encrypted `stringData.config.yaml` blob, so none of its keys can be read without decrypting. Config-level facts below are **inferred** from the plugin repo, its e2e config, the upstream `config.example.yaml`, and the live model catalog. They are not read from the live config.
- `~/k8s-conf/apps/cpamp/release.yaml` — `seakee/cpa-manager-plus`, a CPA usage dashboard that runs alongside CPA.
- `~/cpa-quota-api-extension` at `25f4207` — README, CONTEXT.md, `Dockerfile`, `docs/adr/0001–0010`, `providers.go`, `authplugin/`, `sessioncache/`, `e2e/config.yaml`. Upstream submodule `upstream/CLIProxyAPI` is at `v7.3.2`, and the image base is `eceasy/cli-proxy-api:v7.3.2`.
- Client config (read only, no secrets copied): `~/.config/opencode/opencode.jsonc`, `~/opencode-cliproxyapi` (the `@jonmast/opencode-cliproxyapi` fork: README, `src/catalog.ts`), `~/.pi/agent/{models.json,settings.json,auth.json}` (read for key names and types only), and the live OpenCode provider/model list.
- Bifrost docs (`maximhq/bifrost@dev`): `docs/providers/supported-providers/{opencode,github-copilot}.mdx`, `docs/providers/request-options.mdx`, `docs/deployment-guides/config-json/client.mdx`, `core/schemas/useragents.go`, and the `plugins/` tree listing.
- Meridian docs (`rynfar/meridian@main`): `README.md`, `MONITORING.md`, `docs/agents.md`, `docs/configuration.md`.

## Who talks to CPA today

| Client | Via CPA? | Evidence |
|---|---|---|
| **OpenCode** | **Yes. It is the only client.** | `opencode.jsonc` loads the `@jonmast/opencode-cliproxyapi` plugin. Agent models are `cliproxyapi-opencode-go/{mimo-v2.5,deepseek-v4-flash}` and `cliproxyapi-anthropic/claude-fable-5-1`, and this research session itself runs on `cliproxyapi-anthropic/claude-opus-5-5`. The plugin exposes three provider groups: `cliproxyapi-anthropic` (17 models), `cliproxyapi-opencode-go` (35), and `cliproxyapi` (39, the Copilot catalog). |
| **Pi** | **No.** | `~/.pi/agent/models.json` defines `opencode-go` with no base URL override, so Pi uses the built-in upstream directly. `auth.json` holds `opencode-go: api_key` and `anthropic: oauth`, and `settings.json` loads `npm:pi-claude-auth`. Pi reaches the Claude subscription and OpenCode Go directly. Parity for Pi therefore means a *new* dependency on the Gateway, not preserving an existing one. |
| Hermes (`k8s-conf/apps/hermes`) | No | `base_url: https://opencode.ai/zen/go/v1`, which goes straight to OpenCode Go. |
| cpamp (`seakee/cpa-manager-plus`) | Yes, over the management API | A usage collector/dashboard at `cpamp.homelab.jonmast.com` (`USAGE_COLLECTOR_MODE: auto`, a SQLite usage DB). It is an operator tool, not an LLM client. |
| Browser / operator | Yes | The CPAMGMT management panel hosts the *CPA Quota* and *Session Cache* plugin panels at `cliproxy.homelab.jonmast.com`. |

Aside: `oh-my-opencode-slim.json` references `opencode-go/*` and `omniroute/cc/*` models. Neither provider is present in the live OpenCode provider list, so these presets look stale or unused, and none of them route through CPA.

## Inventory

**Used by:** **OC** = OpenCode, **Pi** = Pi, **Op** = operator (browser, dashboards). Pi is listed only where it would *gain* a dependency.

### A. Upstreams served (CPA core + provider plugins)

| Capability | Used by | Candidate homes | Notes |
|---|---|---|---|
| **Claude subscription serving** (OAuth credential on the `auth` PVC, token refresh, Claude Code request cloaking) | OC (`cliproxyapi-anthropic/*`: the `heavy` agent and the primary chat model). Pi would gain it; today it uses `pi-claude-auth` directly. | **Meridian built-in** (Agent SDK, `claude login`, profiles) behind a Bifrost `anthropic`-type Upstream | CPA replays raw Messages calls with cloaking (`disable-claude-cloak-mode` defaults false upstream). Meridian runs requests through the Agent SDK instead, which is a different mechanism with the same subscription. Model IDs will differ: CPA exposes 17 `anthropic/`-prefixed IDs, while Meridian lists "available Claude models" at `GET /v1/models`. |
| **Anthropic Messages endpoint** (`/v1/messages`) | OC. The CPA OpenCode plugin routes Anthropic-capable models (decided from models.dev) through the Anthropic SDK. | **Bifrost built-in** (Anthropic integration), forwarding to Meridian | This is a path and client-config change, not a gap. The Bifrost → Meridian hop shape belongs to its own ticket. |
| **OpenCode Go upstream** (`cpa-opencode-go-auth.so`: auth from `auths/opencode-go.json`, provider key `opencode-go`) | OC (`explore`, `light`, `medium`, `title` agents; 35 models). Pi would gain it. | **Bifrost built-in `opencode-go` provider** (default base `https://opencode.ai/zen/go`, chat + streaming + list models); a Plugin only for the gaps below | This is the largest custom surface today. Its parts: (1) runtime model **discovery** from oc-go `/models` (ADR-0002). Bifrost lists models natively. (2) Its own executor, so that **`x-opencode-session`** reaches oc-go (ADR-0003). See the header row. (3) The **reasoning-level overlay from models.dev** (ADR-0007). See the thinking row. (4) Model-prefix stripping before the upstream call. Bifrost's `provider/model` naming does this natively. |
| **Per-request client header forwarding to the upstream** (`x-opencode-session` required by oc-go) | OC | **Bifrost built-in** `x-bf-eh-*` extra headers (+ `header_filter_config`), **or a small Plugin** that copies an allow-list of unprefixed client headers | Bifrost forwards only headers that carry the `x-bf-eh-` prefix. OpenCode sends a bare `x-opencode-session`. Bifrost *reads* `x-session-affinity`/`x-session-id` for key stickiness and OTel grouping (`HarnessSessionHeaders` in `core/schemas/useragents.go`), but that is not forwarding. **Unverified:** whether Bifrost forwards unprefixed headers to `opencode-go`. The same question applies to Meridian, which needs `x-opencode-session` or `x-session-affinity` for SDK session reuse and `x-meridian-agent` for adapter selection (`docs/agents.md`). |
| **GitHub Copilot upstream** (third-party `cliproxyapi-copilot.so` v0.3.3, baked into the image; a personal `ghu_*` GitHub user token) | OC catalog only (`cliproxyapi/*`, 39 models incl. `gpt-5.5`, `claude-opus-4.8`, `gemini-3.5-flash`, embeddings). No agent in `opencode.jsonc` pins one, so actual use is unknown. | Bifrost built-in `github-copilot`; new Plugin; **drop** | Bifrost's provider authenticates as a **GitHub App billed to an organization**, or takes a static Copilot token that expires after about 30 minutes and is never refreshed. Neither matches a personal-seat OAuth token. Parity would need a Plugin or a custom key refresher, so ask whether Copilot is worth keeping at all. |
| **Model catalog** (`GET /v1/models`, with `anthropic/` and `opencode-go/` prefixes that the OC plugin splits into provider groups) | OC (through `@jonmast/opencode-cliproxyapi`) | **Bifrost built-in** `/v1/models` (models already namespaced `provider/model`; `x-bf-list-models-provider` filter) | The `@jonmast/opencode-cliproxyapi` client plugin is CPA-specific: it reads CPA's Codex catalog. Whether it is replaced by a Bifrost-aware plugin, a stock OpenAI-compatible provider, or Meridian's own OpenCode plugin is a client and model-routing question. |
| **Thinking/reasoning levels** (the OC plugin reads per-model levels from CPA's Codex catalog `/v1/models?client_version=1` and creates `#level` variants; CPA converts effort into each upstream's format, e.g. budgets for Claude 4.5) | OC | Bifrost built-in (param conversion across providers); Meridian built-in for Claude (model/effort variants in `GET /v1/models`); client-side metadata from models.dev; **Plugin** only if none of these covers it | The OpenCode Go levels in CPA come from the auth plugin's models.dev overlay (ADR-0007), because oc-go's `/models` carries no capability data. |
| **OpenAI ↔ Anthropic protocol translation** | OC | **Bifrost built-in** | Needed whenever a client dialect differs from the upstream dialect. |
| **Client authentication** (`api-keys`) | OC (the plugin sends its `apiKey` as a Bearer token) | **Bifrost built-in** (virtual keys, `enforce_auth_on_inference`) | The deployment is LAN only. Meridian's `MERIDIAN_API_KEY` guards only the Gateway → Meridian hop. |
| **Retry, cooldown, credential rotation** (`request-retry` and cooling defaults) | OC (implicitly) | Bifrost built-in (retries & fallbacks, weighted keys) | This is less important here because each provider has one credential. Fallbacks across Upstreams are a new capability, not a parity requirement. |

### B. Operations around CPA

| Capability | Used by | Candidate homes | Notes |
|---|---|---|---|
| **Management API + web panel** (CPAMGMT; `remote-management`) | Op | Bifrost built-in UI and management API; Meridian built-in UI (`/`, `/profiles`, `/telemetry`) | Meridian is ClusterIP-only behind the Gateway, so reaching its UI needs a decision (port-forward, or a route through the Gateway). |
| **Usage statistics feed for cpamp** (`seakee/cpa-manager-plus`) | Op | Bifrost built-in logging plugin (per-request tokens/cost, UI); Phoenix via Bifrost's `otel` plugin; **drop** cpamp | cpamp is a separate app in `k8s-conf` and does not survive CPA. Map #1 already routes tracing to Phoenix. |
| **Persistent credential/state storage + backup** (`auth` RWO PVC, `retain: true`, k8up nightly to MinIO) | OC (indirectly) | Meridian state volume (its `claude login` credentials and session state); Bifrost config store or DB; k8up annotations on the new PVCs | This is infrastructure parity rather than a Plugin. CPA's seed-once config (`cp -n`) means the live config drifts from Git. That is a CPA quirk to avoid, not to reproduce. |
| **Plugin baking into a custom image** (upstream pinned, `.so` files built on a glibc base matching the runtime, third-party `.so` fetched by checksum, e2e harness in CI) | — (build) | Model for the Bifrost Plugin image | Build-infra tickets own this. It is listed here because the Copilot provider being wiped on 2026-08-30 shows the failure mode that baking prevents. |

### C. `cpa-quota-api-extension.so` (quota + health)

| Capability | Used by | Candidate homes | Notes |
|---|---|---|---|
| **Quota polling**: Claude (`api.anthropic.com/api/oauth/usage`), Copilot, OpenCode Go (Codex/Gemini/Antigravity fetchers exist, but this deployment has no such credentials, so they would be dropped) | Op (panel, `/v0/management/plugins/cpa-quota-api-extension/v1/quotas`) | Claude: **Meridian built-in** (`GET /v1/usage/quota[/all]`: five-hour, weekly and model-scoped windows, about a 30 s cache). OpenCode Go and Copilot: **new Plugin** or **drop** | No dashboard in `k8s-conf` consumes this API. Only the panel does, as far as local sources show. |
| **Claude quota observations from response headers** (`anthropic-ratelimit-unified-*`, ADR-0006) | Op | **Meridian built-in** (SDK rate-limit events feed its quota view); drop | Meridian talks to Anthropic through the Agent SDK, so the Gateway probably never sees these headers. A Bifrost Plugin could not reproduce this unless Meridian passes them through. |
| **Usage profile and projection** (per-hour/day-type shape, `on_track`/`tight`/`will_exhaust` verdicts, ADR-0004) | Op | **New Plugin** (or a standalone service reading Meridian quota + Bifrost logs); **drop** | Neither Bifrost nor Meridian has a built-in forecast. Meridian shows the current level and reset time only. |
| **Account pool health, incidents, capacity history, webhooks** (SQLite; states `healthy`…`rate_limited`) | Op | Bifrost built-in logs (errors per provider/key); **drop** | Designed for large credential pools. Each provider here has one credential. Whether a `webhook-url` is set is unknown (config encrypted). |
| **CPA Quota panel** in CPAMGMT | Op | Meridian UI (Claude quota); Bifrost UI; drop | Follows whatever happens to the rows above. |

### D. `cpa-session-cache.so` (prompt-cache observation)

| Capability | Used by | Candidate homes | Notes |
|---|---|---|---|
| **Per-session prompt-cache capture** (Anthropic messages and OpenAI chat completions normalized to Anthropic-shaped counters, ADR-0009; session identity `metadata.user_id` → `conversation_id` → `x-opencode-session`/`X-Session-Id`/`x-session-affinity`) | Op, about OC traffic | Meridian built-in telemetry (per-request cache read/creation tokens, CHR, "cache miss on resume" anomalies, **Claude only**); Bifrost built-in logging (tokens per request, sessions grouped by harness headers); Phoenix via `otel`; **new Plugin** for the rest | Meridian and Bifrost cover the raw numbers. Neither covers the next two rows. |
| **Cache expiry countdown** (newest request + declared TTL; `ttl_source` of `declared`/`default`/`none`/`unknown`) | Op | **New Plugin**; drop | Needs the request's `cache_control` TTL together with the response usage. |
| **Subagent session lineage** (OpenCode `x-parent-session-id`, ADR-0008) | Op | **New Plugin**; Phoenix (OTel attributes); drop | Bifrost deliberately does **not** use `x-parent-session-id` as a session key (`useragents.go` comment), so parent→child links need a Plugin or an OTel attribute. |
| **Session Cache panel** (session list, per-request bar chart) | Op | New Plugin (Bifrost has no plugin-UI mechanism like CPAMGMT resources; unverified); Phoenix views; drop | |

## Summary for #11

- **Only OpenCode depends on CPA.** Pi and Hermes go straight to their upstreams. Pi joining the Gateway is new scope, not parity.
- **Built-in homes cover most of the serving path.** Claude goes to Meridian, and OpenCode Go goes to Bifrost's native `opencode-go` provider. Translation, catalog, client auth and retries are Bifrost built-ins.
- **Real gaps that would need a Plugin or a drop:**
  1. Forwarding bare `x-opencode-session` (and Meridian's session/agent headers) through Bifrost. This is unverified and may be solvable with `x-bf-eh-*` on the client instead.
  2. The Copilot upstream. Bifrost's provider requires a GitHub App with org billing, which does not match a personal token.
  3. OpenCode Go and Copilot quota polling.
  4. Quota projection.
  5. Session-cache expiry and subagent lineage.
  6. Reasoning levels for OpenCode Go, if no built-in or client-side path supplies them.
- **Likely drops:** pool health, incidents and webhooks (single-credential providers), the Codex/Gemini/Antigravity fetchers, and cpamp.

## Open / unverified

- The exact live CPA config (credential `prefix`, `routing`, `usage-statistics-enabled`, cloak settings, quota `webhook-url`) is encrypted and was not decrypted. Rows above that depend on it are inferred.
- Whether Bifrost forwards unprefixed client headers to `opencode-go` or to a custom Anthropic Upstream (Meridian).
- Whether the Copilot models are actually used. There is no pinned agent, and the only evidence would be CPA/cpamp usage history.
