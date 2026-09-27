# bifrost-meridian chart

Umbrella chart for the stack. It deploys the Gateway and the Quota Service. The Gateway is the upstream [`bifrost` chart](https://github.com/maximhq/bifrost/tree/main/helm-charts/bifrost), unforked and pinned in `Chart.yaml`, with the wiring from ADR 0001 as defaults. Everything under `bifrost:` in `values.yaml` goes to that chart. The Quota Service is bjw-s [`app-template`](https://github.com/bjw-s-labs/helm-charts) aliased as `quota-service`; everything under `quota-service:` goes to it.

`version` stays `0.0.0` on `main`; releases stamp it from the tag (ADR 0002).

## Defaults

- Config store and log store on external Postgres, so it renders a Deployment with no PVC. Each pool is capped at 10 open / 2 idle connections.
- Log bodies go to MinIO (`object_storage` type `s3`, `force_path_style: true`). Content logging is on. `client.log_retention_days: 30`. Bifrost's cleaner may not delete bucket objects, so the bucket also needs a lifecycle rule.
- `source_of_truth: "config.json"`. Built-in admin auth is off.
- Virtual Keys: `client.enforce_auth_on_inference: true`, so every inference request needs a key (`x-api-key`, `Authorization: Bearer` or `x-bf-vk`). No `governance.virtual_keys` section is rendered; keys are created in the dashboard and live only in the DB, so they survive restarts. Keep `bifrost.bifrost.governance.virtualKeys` empty, or config.json would prune them. See [the first-keys runbook](../../docs/runbooks/first-virtual-keys.md).
- Two Traefik Ingresses on `routes.host` (upstream `ingress` stays off), sharing TLS secret `bifrost-tls` (requested from cluster issuer `cf-jonmast` by `bifrost-ui` only, so cert-manager keeps one Certificate):
  - `bifrost-inference`: every inference prefix in `routes.inferencePrefixes` (integrations `/v1/`, `/openai/`, `/anthropic/`, … and passthroughs `/anthropic_passthrough/`, …), with no auth middleware; the Gateway enforces Virtual Keys.
  - `bifrost-ui`: `/`, behind the `routes.middleware` forward-auth. This covers the dashboard, `/api/*` (which returns Virtual Key values in plaintext), `/ws`, `/metrics` and MCP.
  - Traefik ranks longer rules first, so the prefixes win over `/`, and a prefix added by a later Bifrost upgrade falls behind auth until added to the list. Bare prefixes without the trailing slash (`/v1`) also fall behind auth; clients always call a sub-path.
- A `postgres-init` init container (`ghcr.io/onedr0p/postgres-init:16`) creates the Gateway's role and database.
- Image `ghcr.io/jonmast/bifrost-with-plugins:dev`, stamped at release.
- No Plugins enabled (`bifrost.bifrost.plugins.custom: []`). The image ships the hello-world canary, which stays off.
- An `opencode-go` provider (Bifrost's native OpenCode Go provider, default base URL `https://opencode.ai/zen/go`), keyed `env.OPENCODE_GO_API_KEY` from `bifrost-secrets` for all models. Clients use `<gateway>/v1` with models `opencode-go/<model>`.
- `client.header_filter_config.allowlist` lists every header the Upstreams rely on: `x-opencode-session`, `x-opencode-request`, `x-opencode-client`, `x-opencode-project`, `user-agent`, `x-meridian-agent`, `anthropic-beta`, `x-request-id` and the canary's `x-bifrost-meridian-canary`. A set allowlist forwards listed headers under their bare names and drops everything else, so add any new header here. Go needs `x-opencode-session`, which OpenCode only sends when its provider ID starts with `opencode`; see [the stopgap OpenCode config](../../docs/opencode-stopgap-config.md).
- Bifrost's built-in `otel` plugin traces every request to Phoenix over OTLP/HTTP: trace type `genai_extension`, header `x-project-name: bifrost`, `Authorization` from `env.PHOENIX_OTLP_AUTH`, traces grouped by session (`x-bf-session-id`). All `plugin.*` spans and overhead spans are dropped. No sampling or redaction. Passthrough spans carry session, latency, cost and request id, but no prompts, tools or tokens.
- Quota Service: 1 replica of `ghcr.io/jonmast/quota-service:dev` (stamped at release), `/healthz` for liveness and readiness, `TZ=America/New_York`. Its Ingress serves `quota.homelab.jonmast.com` with **no auth** (no middleware), `cert-manager.io/cluster-issuer: cf-jonmast` and TLS Secret `quota-tls`. It connects to Postgres database `quota` as the role in `quota-postgres-credentials`; `k8s-conf`'s postgres-init creates that database and role, not this chart.

## Site values

`k8s-conf` must set these. `ci/site-values.yaml` is a worked example.

| Value | Meaning |
|---|---|
| `bifrost.postgresql.external.host` | Postgres (CNPG read-write Service) host |
| `bifrost.postgresql.external.port` | Postgres port (default `5432`) |
| `bifrost.postgresql.external.user` / `.database` | Gateway role and database (default `bifrost` / `bifrost`) |
| `bifrost.postgresql.external.sslMode` | default `disable` |
| `bifrost.initContainers` | The `postgres-init` container. Upstream values aren't templated, so its `INIT_POSTGRES_HOST`, `INIT_POSTGRES_USER` and `INIT_POSTGRES_DBNAME` must repeat the host, user and database above. Overriding a list replaces it, so copy the whole entry from `values.yaml`. |
| `bifrost.storage.logsStore.objectStorage.endpoint` | MinIO endpoint URL, e.g. `http://minio.minio.svc:9000` |
| `bifrost.storage.logsStore.objectStorage.bucket` | Bucket for log bodies |
| `bifrost.storage.logsStore.objectStorage.region` / `.prefix` | default `us-east-1` / `bifrost` |
| `bifrost.bifrost.plugins.otel.config.collector_url` | Phoenix OTLP/HTTP traces URL including `/v1/traces`, e.g. `http://phoenix-svc.phoenix.svc.cluster.local:6006/v1/traces`. Bifrost doesn't append the path. |
| `routes.middleware` | **Required.** Traefik forward-auth Middleware for `bifrost-ui`, as `<namespace>-<name>@kubernetescrd`, e.g. `bifrost-tinyauth@kubernetescrd` |
| `routes.host` / `.tlsSecret` / `.clusterIssuer` / `.className` | default `bifrost.homelab.jonmast.com` / `bifrost-tls` / `cf-jonmast` / `traefik` |
| `routes.inferencePrefixes` | Paths served without SSO. Overriding replaces the whole list. |
| `bifrost.image.repository` / `.tag` | Gateway image, normally left as released |
| `quota-service.controllers.quota-service.containers.app.env.PGHOST` | Required: Postgres host for the Quota Service (same CNPG Service). Empty makes pgx fall back to a Unix socket. |
| `quota-service.ingress.app.hosts[0].host` / `.tls[0]` | Quota Service host and TLS Secret (default `quota.homelab.jonmast.com` / `quota-tls`). Overriding a list replaces it, so set both host lists. |
| `quota-service.controllers.quota-service.containers.app.image.tag` | Quota Service image, normally left as released |
| `bifrost.bifrost.plugins.custom` | Plugins to enable: `{name: <dir>, enabled: true, path: /app/plugins/<dir>.so, config: {}}`. Each `path` must exist in the image; CI checks this. |

## Secrets

The chart creates no Secrets. `k8s-conf` provides these in the release namespace. The names are the defaults; each can be overridden where noted.

| Secret | Keys | Used for | Override |
|---|---|---|---|
| `bifrost-secrets` | `encryption_key` | Gateway `encryption_key` (`env.BIFROST_ENCRYPTION_KEY`) | `bifrost.bifrost.encryptionKeySecret` |
| | `opencode_go_api_key` | OpenCode Go API key: the Gateway's `opencode-go` provider (`env.OPENCODE_GO_API_KEY`) and the Quota Service (`OPENCODE_GO_API_KEY`) | `bifrost.bifrost.providerSecrets.opencode-go.{existingSecret,key}`; the Quota Service env |
| | `minio_access_key_id`, `minio_secret_access_key` | MinIO credentials (`env.BIFROST_OBJECT_STORAGE_*`) | `bifrost.storage.logsStore.objectStorage.{existingSecret,accessKeyIdKey,secretAccessKeyKey}` |
| `bifrost-postgres-credentials` | `password` | Gateway role password, for the Gateway (`env.BIFROST_POSTGRES_PASSWORD`) and postgres-init | `bifrost.postgresql.external.{existingSecret,passwordKey}` and the init container |
| | `session-token`, `role-arn` | Optional upstream references; leave absent for MinIO | |
| `bifrost-phoenix-key` | `authorization` | Phoenix OTLP auth header value, `Bearer <key>` (`env.PHOENIX_OTLP_AUTH`) | `bifrost.bifrost.providerSecrets.phoenix.{existingSecret,key}` |
| `quota-postgres-credentials` | `username`, `password` | Quota Service role (`PGUSER`, `PGPASSWORD`); database `quota`, created with the role by `k8s-conf`'s postgres-init | the Quota Service env |
| `meridian-api-key` | `api-key` | `MERIDIAN_API_KEY` for the Quota Service → Meridian hop; read directly, same namespace | the Quota Service env |
| `postgres-superuser` | `username`, `password` | Postgres superuser for postgres-init, reflected from the CNPG namespace | the init container |

## Checks

```sh
scripts/check-chart.sh <image> [values.yaml...]
```

Builds dependencies, lints, renders with `ci/site-values.yaml`, validates with kubeconform and asserts that the Gateway runs `<image>`, every enabled Plugin exists in it, no Secret is rendered and every Secret reference uses a name above, the `otel` plugin config and its auth Secret are as described, Virtual Keys are enforced with none rendered, both Ingresses route as described, and the Quota Service runs `$QUOTA_IMAGE` (if set), reads the Secrets above, probes `/healthz` and has a TLS Ingress at `quota.homelab.jonmast.com` without auth middleware. CI runs it against the locally built image with `ci/plugins-values.yaml`, which enables the canary. Needs helm, kubeconform, docker and mikefarah `yq` v4.
