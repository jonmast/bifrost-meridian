# Bifrost → Phoenix tracing

Research for [#5](https://github.com/jonmast/bifrost-meridian/issues/5) (part of map [#1](https://github.com/jonmast/bifrost-meridian/issues/1)).

**Question:** How do Gateway traces reach the Arize Phoenix instance that is already deployed? This covers Bifrost's OTel plugin, how Phoenix ingests OTLP and what it expects from OpenInference, whether the plugin works in a custom dynamically linked image, what Meridian adds, and where Phoenix lives in `~/k8s-conf`.

Sources were read on 2026-09-24 at these pins:

- Bifrost `main` @ [`cefde78`](https://github.com/maximhq/bifrost/tree/cefde78ba0e574f03da111e3fdcb9f4286e5ccc4) (transports `v2.2.3`, `plugins/otel` `v1.5.6`)
- Phoenix tag [`arize-phoenix-v20.10.0`](https://github.com/Arize-ai/phoenix/tree/arize-phoenix-v20.10.0), which is the version running in the cluster
- Meridian `main` @ [`c47f267`](https://github.com/rynfar/meridian/tree/c47f267b9cbadf97e98bcf88c622031409c90d60)
- the local `~/k8s-conf` checkout, plus read-only `kubectl get`

## TL;DR

- **Path:** Bifrost's built-in `otel` plugin sends OTLP to Phoenix. A collector is not required. There are two in-cluster targets:
  - HTTP: `http://phoenix-svc.phoenix.svc.cluster.local:6006/v1/traces`
  - gRPC: `phoenix-svc.phoenix.svc.cluster.local:4317`
- **Auth is required.** Phoenix runs with `enableAuth: true`, so every export needs `authorization: Bearer <key>`. The key can be a Phoenix system API key or `PHOENIX_ADMIN_SECRET`. Neither exists as a k8s Secret today.
- **Conventions:** Bifrost can only emit **OTel GenAI semconv** (`genai_extension`). Its `open_inference` option is marked "Coming soon" and does nothing. Since v15.10.0, Phoenix converts `gen_ai.*` attributes to OpenInference when it ingests them. That gives Phoenix the span kind, model, provider, token counts (cache tokens included), invocation params, finish reasons and `session.id`.
- **Main gap:** Bifrost serialises `gen_ai.input.messages` / `gen_ai.output.messages` as `[{"role","content"}]`. Phoenix validates them against the semconv `parts` schema, rejects them, and drops the whole list silently. So **the Phoenix UI would likely show no prompt or completion messages.** The raw attributes are still stored. This conclusion comes from reading the source and needs a prototype to confirm.
- **Custom image:** `otel` is compiled into `bifrost-http` as a built-in and written in pure Go. It is not a `.so` Plugin. It works the same in a static or a dynamically linked build.
- **Meridian:** it has **no OTLP/OpenTelemetry export**. It offers its own dashboard (`/telemetry`), optional SQLite history and a Prometheus `/metrics` endpoint. It does not propagate `traceparent`. It does honour an inbound `x-request-id`.

## 1. The Phoenix deployment (`~/k8s-conf`)

| Item | Value | Source |
|---|---|---|
| HelmRelease | `phoenix` in namespace `phoenix`, chart `phoenix-helm` `12.0.11` | `apps/phoenix/release.yaml` |
| Chart source | OCI `oci://registry-1.docker.io/arizephoenix` (HelmRepository `arize`) | `sources/arize.yaml` |
| Image (live) | `docker.io/arizephoenix/phoenix:version-20.10.0-nonroot` | `kubectl -n phoenix get deploy phoenix` |
| Service | `phoenix-svc`, `ClusterIP`, ports `phoenix-grpc 4317`, `phoenix-app 6006`, `phoenix-metrics 9090` | `kubectl -n phoenix get svc` |
| Ingress | `phoenix.homelab.jonmast.com` (traefik, TLS `cf-jonmast`), UI and HTTP API | `release.yaml` |
| NetworkPolicies | none in `phoenix` ns | `kubectl -n phoenix get networkpolicy` |
| Auth | `auth.enableAuth: true`, OIDC via Pocket ID, `createSecret: false` | `release.yaml` |
| Secrets | `phoenix-generated` (mittwald secret-generator: `PHOENIX_SECRET`, `PHOENIX_POSTGRES_PASSWORD`, `PHOENIX_DEFAULT_ADMIN_INITIAL_PASSWORD`), `phoenix-pocketid-client` (SOPS) | `generated-secrets.yaml`, `pocketid-client.sops.yaml` |
| Storage | shared CNPG `postgres-rw.db.svc.cluster.local`, db `phoenix`, `defaultRetentionPolicyDays: 90` | `release.yaml` |
| Prometheus | off (`server.enablePrometheus: false`), although the Service still lists 9090 | `release.yaml` |

Phoenix listens for OTLP in two places. gRPC is on its own port, `4317` (`server.grpcPort`, env `PHOENIX_GRPC_PORT`). OTLP/HTTP shares the app port, **`6006` at `/v1/traces`**. Phoenix does not open a `4318`. Sources: chart `values.yaml` `server.grpcPort`/`server.port`, [Phoenix `routers/v1/traces.py`](https://github.com/Arize-ai/phoenix/blob/arize-phoenix-v20.10.0/src/phoenix/server/api/routers/v1/traces.py).

The release overrides `auth.secret` with its own list, and that list drops the chart's default `PHOENIX_ADMIN_SECRET` entry. **So `PHOENIX_ADMIN_SECRET` is not set today.**

## 2. Phoenix OTLP ingest

### Transport

- **OTLP/HTTP** `POST /v1/traces`:
  - Accepts **only** `Content-Type: application/x-protobuf` and returns 415 for anything else, JSON included.
  - Accepts `Content-Encoding: gzip`/`deflate`.
  - Accepts an optional `x-project-name` header.
  - Source: [`routers/v1/traces.py`](https://github.com/Arize-ai/phoenix/blob/arize-phoenix-v20.10.0/src/phoenix/server/api/routers/v1/traces.py).
- **OTLP/gRPC** on 4317. When auth is on, an `ApiKeyInterceptor` checks it. Sources: [`server/grpc_server.py`](https://github.com/Arize-ai/phoenix/blob/arize-phoenix-v20.10.0/src/phoenix/server/grpc_server.py), [`server/bearer_auth.py`](https://github.com/Arize-ai/phoenix/blob/arize-phoenix-v20.10.0/src/phoenix/server/bearer_auth.py).

### Auth (enableAuth is on)

- Both transports need `authorization: Bearer <token>`. The token is one of:
  - a **system API key**, which only an admin can create in Settings, or through the REST API from an admin session or `PHOENIX_ADMIN_SECRET`
  - a user API key whose role is not VIEWER. VIEWER keys get `PERMISSION_DENIED` on gRPC and 403 on `POST /v1/traces`.
  - `PHOENIX_ADMIN_SECRET`, which authenticates as the system user. It must be at least 32 characters, contain a digit and a lowercase letter, and differ from `PHOENIX_SECRET` ([`config.py`](https://github.com/Arize-ai/phoenix/blob/arize-phoenix-v20.10.0/src/phoenix/config.py)).
- The docs say to use a **lowercase** `authorization` header name so it also works over gRPC. Source: [Phoenix auth docs](https://arize.com/docs/phoenix/self-hosting/features/authentication).
- Keys cannot be provisioned declaratively except through `PHOENIX_ADMIN_SECRET`. A system key is minted once by hand or with an API call, then stored as a Secret.

### Project routing

The project is resolved in this order ([`traces.py` `_add_spans`](https://github.com/Arize-ai/phoenix/blob/arize-phoenix-v20.10.0/src/phoenix/server/api/routers/v1/traces.py), [`utilities/project.py`](https://github.com/Arize-ai/phoenix/blob/arize-phoenix-v20.10.0/src/phoenix/utilities/project.py)):

1. the `x-project-name` header (HTTP only)
2. the resource attribute `openinference.project.name`
3. `default`

### OpenInference expectations and GenAI conversion

The Phoenix UI is built on OpenInference attributes such as `openinference.span.kind`, `llm.model_name`, `llm.input_messages.*`, `llm.token_count.*` and `session.id`. Since **v15.10.0** ([CHANGELOG, "convert OTel GenAI semconv attrs to OpenInference" #13267](https://github.com/Arize-ai/phoenix/blob/arize-phoenix-v20.10.0/CHANGELOG.md)), `decode_otlp_span` runs `get_openinference_attributes()` over every span that has a `gen_ai.*` attribute. It uses `setdefault`, so any OpenInference attribute already on the span wins. Sources: [`trace/otel.py`](https://github.com/Arize-ai/phoenix/blob/arize-phoenix-v20.10.0/src/phoenix/trace/otel.py), [`trace/gen_ai/conversion.py`](https://github.com/Arize-ai/phoenix/blob/arize-phoenix-v20.10.0/src/phoenix/trace/gen_ai/conversion.py).

The conversion does the following:

- **Span kind:** `gen_ai.operation.name` `chat`/`text_completion`/`generate_content` becomes LLM. `embeddings` becomes EMBEDDING, `execute_tool` becomes TOOL, and `invoke_agent` becomes AGENT. With no operation name, spans that have input or output messages or a request model become LLM.
- **Direct mappings:** `gen_ai.request.model`, `gen_ai.provider.name` (mapped to `llm.provider`/`llm.system`), `gen_ai.usage.input_tokens`/`output_tokens`, `gen_ai.usage.cache_read.input_tokens`/`cache_creation.input_tokens`, request params (as invocation parameters), `gen_ai.response.finish_reasons`, `gen_ai.response.id`/`model`, `gen_ai.conversation.id` (mapped to `session.id`), `gen_ai.tool.definitions` and `gen_ai.tool.*` call attributes.
- **Messages:** `gen_ai.input.messages`, `gen_ai.output.messages` and `gen_ai.system_instructions` are validated against the semconv JSON schema. A `ChatMessage` there needs `role` **and `parts`** (a list of typed parts such as `{"type":"text","content":…}`). `_validate_root_list` notes that "a single malformed item drops the whole payload", and it returns `[]` when validation fails.

## 3. Bifrost OTel plugin

### What it is

- `plugins/otel` is a **built-in** Bifrost plugin. `transports/go.mod` requires `github.com/maximhq/bifrost/plugins/otel v1.5.6`. `transports/bifrost-http/server/plugins.go` instantiates it by name (`case otel.PluginName: … otel.Init(...)`), and `lib/config.go` lists it with the built-ins.
- It is compiled into the `bifrost-http` binary and is pure Go (`net/http`, `google.golang.org/grpc`, OTLP protos). **It does not go through the `.so` dynamic Plugin loader.** It therefore works the same in the official static image and in a custom dynamically linked build of `transports/bifrost-http`. The only condition is that the custom build keeps the stock plugin registration, which it does unless someone edits `server/plugins.go`.
- For reference, the official `transports/Dockerfile` builds with `CGO_ENABLED=1` and `-extldflags '-static'` on alpine/musl. The static linking is there for sqlite. The OTel plugin has no cgo dependency.

### Config (`config.json` → `plugins[]`, name `otel`)

Sources: [`docs/features/observability/otel.mdx`](https://github.com/maximhq/bifrost/blob/cefde78ba0e574f03da111e3fdcb9f4286e5ccc4/docs/features/observability/otel.mdx), [`plugins/otel/main.go`](https://github.com/maximhq/bifrost/blob/cefde78ba0e574f03da111e3fdcb9f4286e5ccc4/plugins/otel/main.go).

- **Shape:** the canonical form is `{"profiles":[…], "plugin_span_filter":{…}, "export_overhead_spans":bool}`. A legacy single-profile object is still accepted, and each profile is its own export target.
- **Profile fields:**
  - identity and transport: `enabled` (default true), `traces_enabled` (default true), `service_name` (default `bifrost`), `collector_url` (supports `env.VAR`), `protocol` (`http` or `grpc`)
  - `trace_type`: only `genai_extension` works
  - auth and TLS: `headers`, `trace_headers` and `metrics_headers` (values support `env.VAR`), `tls_ca_cert`, `insecure` (**defaults to true**; for gRPC that means plaintext)
  - export behaviour: `export_timeout` (default 5 s, max 60)
  - content and session controls: `request_headers`, `disable_content_logging`, `disable_root_span_content`, `export_raw_payloads`, `group_traces_by_session`
  - metrics: `metrics_enabled`, `metrics_endpoint`, `metrics_push_interval`, `overhead_breakdown_enabled`
- **HTTP client** ([`http.go`](https://github.com/maximhq/bifrost/blob/cefde78ba0e574f03da111e3fdcb9f4286e5ccc4/plugins/otel/http.go)): POSTs protobuf `ExportTraceServiceRequest` with `Content-Type: application/x-protobuf` **to `collector_url` exactly as given**. It does not append `/v1/traces`, so the URL must include the path. It does not gzip. This matches what Phoenix's HTTP endpoint accepts.
- **gRPC client** ([`grpc.go`](https://github.com/maximhq/bifrost/blob/cefde78ba0e574f03da111e3fdcb9f4286e5ccc4/plugins/otel/grpc.go)): `collector_url` is `host:port`. Headers are sent as gRPC metadata, and `metadata.New` lowercases the keys.
- **Export behaviour:** one export per completed trace, run asynchronously. A circuit breaker opens after 5 consecutive failures and stays open for 30 s. Failure logs are throttled (`main.go` constants).
- **Resource attributes:** the plugin reads `OTEL_RESOURCE_ATTRIBUTES` and adds those attributes to every span's resource. Setting `OTEL_RESOURCE_ATTRIBUTES=openinference.project.name=<name>` therefore routes traces to a Phoenix project over either transport. Alternatively, `headers: {"x-project-name": …}` does the same over HTTP only.

### Trace types

- The docs table lists `genai_extension` as ✅ Released and both `vercel` and `open_inference` as "🔄 Coming soon".
- The UI disables `open_inference` ("Coming soon") in `ui/app/workspace/observability/fragments/otelFormFragment.tsx`.
- In the Go code, `TraceTypeGenAIExtension` is the only constant. The profile's `traceType` is stored but no conversion branches on it.
- No upstream issue about OpenInference/Phoenix turned up (`gh search issues --repo maximhq/bifrost "openinference OR phoenix OR open_inference"` returned nothing).

### What Bifrost emits

Sources: [`core/schemas/trace.go`](https://github.com/maximhq/bifrost/blob/cefde78ba0e574f03da111e3fdcb9f4286e5ccc4/core/schemas/trace.go), [`core/schemas/otelconv.go`](https://github.com/maximhq/bifrost/blob/cefde78ba0e574f03da111e3fdcb9f4286e5ccc4/core/schemas/otelconv.go), [`core/bifrost.go`](https://github.com/maximhq/bifrost/blob/cefde78ba0e574f03da111e3fdcb9f4286e5ccc4/core/bifrost.go), [`framework/tracing/llmspan.go`](https://github.com/maximhq/bifrost/blob/cefde78ba0e574f03da111e3fdcb9f4286e5ccc4/framework/tracing/llmspan.go), [`core/schemas/spandata.go`](https://github.com/maximhq/bifrost/blob/cefde78ba0e574f03da111e3fdcb9f4286e5ccc4/core/schemas/spandata.go).

- **LLM span:** the name is `"{operation} {model}"`. It carries `gen_ai.provider.name` (for example `anthropic`), `gen_ai.request.model` and `gen_ai.operation.name` (`chat` for Chat Completions and Responses, `text_completion`, `embeddings`, `generate_content`, `execute_tool`).
- **Usage:** `gen_ai.usage.input_tokens`, `output_tokens`, `total_tokens`, `cache_read.input_tokens`, `cache_creation.input_tokens`, `reasoning.output_tokens`, plus `gen_ai.usage.cost` and `bifrost.cost.*`.
- **Request params:** `gen_ai.request.*` (temperature, max_tokens, top_p, …). Tools are emitted as `gen_ai.request.tools`, **not** the semconv `gen_ai.tool.definitions`.
- **Response:** `gen_ai.response.id`/`model`/`finish_reasons`.
- **Session:** `session.id` goes on the root span whenever a session ID is known. Since v2.0.0 it falls back to harness headers (OpenCode's `x-session-affinity` / `x-session-id`) when `x-bf-session-id` is absent ([`docs/providers/request-options.mdx`](https://github.com/maximhq/bifrost/blob/cefde78ba0e574f03da111e3fdcb9f4286e5ccc4/docs/providers/request-options.mdx)). `session.id` is also the OpenInference session key.
- **Messages:** `gen_ai.input.messages` / `gen_ai.output.messages` are JSON arrays of `MessageSummary{role, content, tool_calls, reasoning, attachments, …}`, for example `[{"role":"user","content":"hello"}]`. Bifrost also copies them onto the root span unless `disable_root_span_content` is set.
- **Plugin spans:** each pipeline plugin gets pre- and post-hook spans (`plugin.<name>.<stage>`). `plugin_span_filter` controls which ones are exported.

## 4. Fit: Bifrost GenAI → Phoenix OpenInference

This table comes from reading both codebases. It has not been tested against a running system.

| Phoenix view | Bifrost attribute | Maps? |
|---|---|---|
| Span kind LLM | `gen_ai.operation.name=chat` | ✅ |
| Model / provider | `gen_ai.request.model`, `gen_ai.provider.name` | ✅ |
| Token counts incl. cache read/write | `gen_ai.usage.*` (semconv names) | ✅ |
| Invocation params | `gen_ai.request.temperature` etc. | ✅ |
| Finish reason, response id/model | `gen_ai.response.*` | ✅ |
| Sessions tab | `session.id` (native OI key) | ✅ likely (it is the OpenInference attribute name itself) |
| Input/output messages | `gen_ai.*.messages` as `{role,content}` | ❌ likely dropped: the semconv schema requires `parts`, so validation fails and the whole list is dropped |
| Tool definitions | `gen_ai.request.tools` | ❌ not read (Phoenix reads `gen_ai.tool.definitions`) |
| Cost | `gen_ai.usage.cost`, `bifrost.cost.*` | stored as raw attributes. Phoenix computes its own cost from tokens and model ([`server/cost_tracking`](https://github.com/Arize-ai/phoenix/tree/arize-phoenix-v20.10.0/src/phoenix/server/cost_tracking)) |
| Plugin / overhead spans | no `gen_ai.*` | shown as UNKNOWN-kind spans. Filterable at the source with `plugin_span_filter` / `export_overhead_spans` |

All unmapped attributes are still stored and visible in the span's attribute view. Only the dedicated LLM panels (messages, tools) would be empty.

**To confirm before committing:** run one request through a local Bifrost that exports to Phoenix 20.10.0, then check the LLM span's Info tab for messages and the Sessions tab.

## 5. Meridian telemetry

Sources: [`MONITORING.md`](https://github.com/rynfar/meridian/blob/c47f267b9cbadf97e98bcf88c622031409c90d60/MONITORING.md), [`src/telemetry/`](https://github.com/rynfar/meridian/tree/c47f267b9cbadf97e98bcf88c622031409c90d60/src/telemetry), [`src/proxy/server.ts`](https://github.com/rynfar/meridian/blob/c47f267b9cbadf97e98bcf88c622031409c90d60/src/proxy/server.ts).

- **No OTLP export.** A grep for `opentelemetry|otlp|traceparent|OTEL_` across `src/`, `bin/` and `package.json` finds nothing.
- **What it has:**
  - A `/telemetry` dashboard and JSON API (`/telemetry/requests`, `/telemetry/logs`, `/telemetry/summary`) covering per-request timings, uncached/cache-read/cache-write tokens, cache-hit rate, token anomalies (context spike, cache miss on resume, output explosion), envelope diagnostics and an API-equivalent cost estimate.
  - `/metrics` (Prometheus), rendered from retained records (up to 10k). The counters are **not monotonic**.
  - Subscription quota at `/v1/usage/quota[/all]`.
  - `/telemetry*` and `/metrics` require `MERIDIAN_API_KEY` auth when it is set.
- **Persistence:** in memory by default. `MERIDIAN_TELEMETRY_PERSIST=1` adds SQLite at `~/.config/meridian/telemetry.db` with 7-day retention (`MERIDIAN_TELEMETRY_DB`, `MERIDIAN_TELEMETRY_RETENTION_DAYS`).
- **Correlation:** Meridian uses an inbound `x-request-id` as its request ID (`server.ts`: `c.req.header("x-request-id") || randomUUID()`). Bifrost forwards caller headers only through `x-bf-eh-*` or its header allowlist, and those forwarded headers appear on the `llm.call` span as `gen_ai.request.extra_header.<name>` (otel.mdx, "Caller-Supplied Headers"). Joining a Phoenix span to a Meridian request record would need that header forwarded explicitly. Unverified: whether Bifrost sends its own request ID upstream by default.
- **Overlap with Bifrost:** Bifrost's span already records token and cache counts from the upstream response usage. Meridian's extras are Claude-subscription specific: quota windows, cache-reuse anomalies, SDK session and envelope diagnostics. None of them reach Phoenix. They are available only from Meridian's own UI and API, which are reachable in-cluster (ClusterIP, through the Gateway only).

## 6. Options and trade-offs

### Transport

| | OTLP/HTTP → `:6006/v1/traces` | OTLP/gRPC → `:4317` |
|---|---|---|
| Bifrost support | ✅ protobuf, which is what Phoenix requires | ✅ |
| Project routing | `x-project-name` header or resource attribute | resource attribute only |
| Auth header | `authorization: Bearer …` | same, sent as gRPC metadata |
| Notes | Shares the Phoenix app port. `collector_url` must include `/v1/traces` | Dedicated port. `insecure` defaults to plaintext, which suits in-cluster traffic |

Either works in-cluster over plain HTTP, with no TLS needed on the ClusterIP. Going through the public ingress (`https://phoenix.homelab.jonmast.com/v1/traces`) is also possible over HTTP, but it adds a traefik hop for nothing.

### Credential

| Option | Pros | Cons |
|---|---|---|
| System API key (minted once in the Phoenix UI) → SOPS Secret in the Gateway namespace | Least privilege for ingest, and revocable in the UI | One manual step. It lives outside Git until it is SOPS-encrypted. Rotation is manual |
| Set `PHOENIX_ADMIN_SECRET` (mittwald-generated) and share it with Bifrost (Reflector is already used cluster-wide) | Fully declarative | The token has **admin** power over Phoenix. Needs a `phoenix` release change plus cross-namespace secret sharing |

### Message visibility (the `parts` mismatch)

1. **Accept it.** Phoenix shows LLM spans with model, tokens, params and sessions. Prompts and completions are visible only as raw attributes.
2. **Rewrite the attributes in a custom Plugin.** Convert `gen_ai.*.messages` to the semconv `parts` shape, or add OpenInference `llm.input_messages.*` / `input.value` directly, before export. Bifrost's plugin API and span access would need checking for feasibility.
3. **Add an OTel Collector in between** with a `transform` processor that rewrites the attributes. This adds a component, and OTTL is awkward for restructuring JSON.
4. **Wait for Bifrost `open_inference`** (not scheduled) or Bifrost's adoption of semconv `parts`. Phoenix could also loosen its validator.

### Content and privacy knobs (for the "Phoenix wiring details" follow-up)

- `disable_content_logging` drops all message and tool content.
- `disable_root_span_content` removes the duplicated copy on the root span.
- `export_raw_payloads` exports raw provider bodies up to 256 KB. It is off by default and needs `store_raw_request_response`.
- `request_headers` values are exported **regardless** of the content flags.
- `plugin_span_filter` and `export_overhead_spans` control span volume.
- Bifrost has no sampling knob. It exports every trace.
- On the Phoenix side, retention is already 90 days.

### Illustrative config (not a decision)

```json
{
  "name": "otel",
  "enabled": true,
  "config": {
    "profiles": [{
      "service_name": "bifrost",
      "collector_url": "http://phoenix-svc.phoenix.svc.cluster.local:6006/v1/traces",
      "protocol": "http",
      "trace_type": "genai_extension",
      "headers": {
        "authorization": "env.PHOENIX_OTLP_AUTH",
        "x-project-name": "bifrost"
      }
    }],
    "plugin_span_filter": { "mode": "exclude", "plugins": ["logging", "telemetry", "otel"] }
  }
}
```

In this example `PHOENIX_OTLP_AUTH` holds the full header value, `Bearer <key>`, and is sourced from an `existingSecret`.
