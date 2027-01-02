# bifrost-meridian chart

Umbrella chart for the stack. It deploys the Gateway, Blood Meridian and Sextant, the Telemetry Hub (formerly the Quota Service; its image, values key and hostname keep the old name for now). The Gateway is the upstream [`bifrost` chart](https://github.com/maximhq/bifrost/tree/main/helm-charts/bifrost), unforked and pinned in `Chart.yaml`, with the wiring from ADR 0001 as defaults. Everything under `bifrost:` in `values.yaml` goes to that chart. Blood Meridian and Sextant are each bjw-s [`app-template`](https://github.com/bjw-s-labs/helm-charts), aliased `bloodMeridian` and `quota-service`; everything under `bloodMeridian:` or `quota-service:` goes to the matching alias.

`version` stays `0.0.0` on `main`; releases stamp it from the tag (ADR 0002).

## Upgrading from a release with Meridian

**Breaking change.** The chart no longer deploys the Node Meridian Upstream. Upgrading from a release that did:

- deletes the `meridian` Deployment, Service, ConfigMap (its retention sweep) and PVC, with every transcript and session map on it;
- ignores `meridian.*` and `anthropicUpstream` values, so remove them from `k8s-conf`;
- runs Blood Meridian (`bloodMeridian.enabled` now defaults to `true`) and points the `anthropic-upstream` Service at it.

If the old release already served Claude from Blood Meridian (`anthropicUpstream: bloodMeridian`), nothing else changes. If it still served Meridian, the upgrade is the switch: first make sure Hermes sends a session id (`session_affinity_header: x-session-id` on its `bifrost-claude` provider entry, in every profile's `config.yaml` and the k8s-conf seed), since Blood Meridian answers `400` to a request without one. After the upgrade, restart the Gateway and Sextant so they drop connections to the old pods (see [Blood Meridian](#blood-meridian)). There is no rollback to Meridian short of deploying the previous release.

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
- No Plugins enabled (`bifrost.bifrost.plugins.custom: []`). The image ships the hello-world canary, which stays off, and [`pocket-id`](#pocket-id-sign-in-plugin) (Pocket ID sign-in), also off by default.
- Blood Meridian takes the Gateway's `anthropic` provider slot: one key `env.MERIDIAN_API_KEY` for models `*`, `base_url` `http://anthropic-upstream:3456` (a Service that selects [Blood Meridian](#blood-meridian)'s pods), `allow_private_network: true` (without it the Gateway returns a bare 502) and a 600 s request timeout. Clients send Claude requests to `/anthropic_passthrough` with unprefixed model IDs.
- An `opencode-go` provider (Bifrost's native OpenCode Go provider, default base URL `https://opencode.ai/zen/go`), keyed `env.OPENCODE_GO_API_KEY` from `bifrost-secrets` for all models. Clients use `<gateway>/v1` with models `opencode-go/<model>`.
- An `opencode-jev` custom provider (`base_provider_type: typesafe`, base URL `https://opencode.ai/inference/go/systemone`) serving Jev (`jev-1.14`) from OpenCode Go's System One endpoint, with the same `env.OPENCODE_GO_API_KEY`, so it counts against the Go Quota. It allows decisions only: clients call `<gateway>/v1/decisions` with models `opencode-jev/<model>`.
- An `opencode-images` custom provider (`base_provider_type: gemini`, base URL `https://opencode.ai/inference/google/v1beta`) serving OpenCode Console's image model `gemini-nano-banana-2.1` (Nano Banana 2.1), with the same `env.OPENCODE_GO_API_KEY`. It allows image generation and edits only, and `list_models` is off because the route has no model list. Images bill pay-per-image to the Console balance, not the Go allowance. Clients call `<gateway>/v1/images/generations` with models `opencode-images/<model>`; the Client Plugin hardcodes the model because the Console model list omits image models.
- An `anthropic-api` custom provider (`base_provider_type: anthropic`, base URL `https://api.anthropic.com`, 600 s request timeout) on a pay-per-token Anthropic API key, `env.ANTHROPIC_API_KEY` from `bifrost-secrets`, for all models. Blood Meridian keeps the built-in `anthropic` slot and `/anthropic_passthrough`; clients reach this provider with models `anthropic-api/<model>`.
- A `github-copilot` provider (Bifrost's built-in Copilot integration, models `*`), keyed `env.GITHUB_COPILOT_TOKEN` from `bifrost-secrets`. Bifrost exchanges the GitHub token for short-lived Copilot tokens and refreshes them, looks up the account's plan API host, and sends Copilot's required editor-identity headers. Clients use `<gateway>/v1` with models `github-copilot/<model>`. The token is a `ghu_` Copilot CLI sign-in token or a fine-grained PAT with the **Copilot Requests** permission. The token-exchange and editor headers are undocumented GitHub behaviour; check `/v1/models` for the plan's catalog.
- `client.header_filter_config.allowlist` lists every header the Upstreams rely on: `x-opencode-session`, `x-opencode-request`, `x-opencode-client`, `x-opencode-project`, `user-agent`, `x-meridian-agent`, `anthropic-beta`, `x-request-id` and the canary's `x-bifrost-meridian-canary`. A set allowlist forwards listed headers under their bare names and drops everything else, so add any new header here. Go needs `x-opencode-session`, which OpenCode only sends when its provider ID starts with `opencode`; see [the stopgap OpenCode config](../../docs/opencode-stopgap-config.md). Bifrost doesn't apply the allowlist to `/anthropic_passthrough`: there every client header reaches Blood Meridian except the client's credentials (`x-api-key`, `api-key`, non-OAuth `authorization`), `x-bf-*`, cookies and hop-by-hop headers. That pass-everything behaviour is intended: Blood Meridian accepts any client header ([#65](https://github.com/jonmast/bifrost-meridian/issues/65)).
- Bifrost's built-in `otel` plugin traces every request to Phoenix over OTLP/HTTP: trace type `genai_extension`, header `x-project-name: bifrost`, `Authorization` from `env.PHOENIX_OTLP_AUTH`, traces grouped by session (`x-bf-session-id`). All `plugin.*` spans and overhead spans are dropped. No sampling or redaction. Passthrough spans carry session, latency, cost and request id, but no prompts, tools or tokens.
- The Gateway's `setup_token` is `env.BIFROST_SETUP_TOKEN`, from the `bifrost-setup-token` Secret. With dashboard auth off, Bifrost's OSS setup lock rejects every management-API call (`/api/*`) without it: the dashboard asks for it on its setup screen, and Sextant sends it to read the Gateway's logs.
- Sextant: 1 replica of `ghcr.io/jonmast/quota-service:dev` (stamped at release), `/healthz` for liveness and readiness, `TZ=America/New_York`. It reads Claude Quota from Anthropic with the Claude Login it holds in its database (ADR 0009), signed in on its `/claude/login` page, OpenCode Go Quota from opencode.ai (`OPENCODE_GO_API_KEY` from `bifrost-secrets`), Copilot Quota from GitHub (`COPILOT_TOKEN`, the same token as the Gateway's provider; an empty value turns the copilot Upstream off), telemetry from Blood Meridian (`MERIDIAN_URL` `http://anthropic-upstream:3456`; `MERIDIAN_API_KEY` from `meridian-api-key`), and the Gateway's logs from its Service (`BIFROST_URL`, `http://<release>:8080`, with `BIFROST_SETUP_TOKEN` from `bifrost-setup-token`), and links each request to its log on `BIFROST_DASHBOARD_URL` (`https://bifrost.homelab.jonmast.com`). `PUBLIC_URL` is its own host, which Claude Login warnings link to. It needs egress to `api.anthropic.com`, `platform.claude.com`, `opencode.ai` and `api.github.com`. It connects to Postgres database `quota` as the role in `quota-postgres-credentials`; `k8s-conf`'s postgres-init creates that database and role, not this chart.
- Two Sextant Ingresses on `quota.homelab.jonmast.com`, sharing TLS Secret `quota-tls` (requested from `cf-jonmast` by `quota-service-app` only), split like the Gateway's:
  - `quota-service-app`: `/v1/quota`, `/v1/usage` and `/v1/cache` (and everything under them) and exactly `/healthz`, with **no auth**, for Clients reading Quota, the usage summary and a Session's cache state (ADR 0006).
  - `quota-service-ui`: `/`, behind the forward-auth Middleware in `quota-service.ingress.ui.annotations` (required). This covers the session cache UI, `/v1/sessions` and the Claude Login page.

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
| `bloodMeridian.persistence.home.storageClass` | Storage class for Blood Meridian's 1Gi `$HOME` PVC (default `""`, the cluster default) |
| `routes.middleware` | **Required.** Traefik forward-auth Middleware for `bifrost-ui`, as `<namespace>-<name>@kubernetescrd`, e.g. `bifrost-tinyauth@kubernetescrd` |
| `routes.host` / `.tlsSecret` / `.clusterIssuer` / `.className` | default `bifrost.homelab.jonmast.com` / `bifrost-tls` / `cf-jonmast` / `traefik` |
| `routes.inferencePrefixes` | Paths served without SSO. Overriding replaces the whole list. |
| `bifrost.image.repository` / `.tag` | Gateway image, normally left as released |
| `quota-service.controllers.quota-service.containers.app.env.PGHOST` | Required: Postgres host for Sextant (same CNPG Service). Empty makes pgx fall back to a Unix socket. |
| `quota-service.ingress.ui.annotations["traefik.ingress.kubernetes.io/router.middlewares"]` | **Required.** Traefik forward-auth Middleware for `quota-service-ui`, normally the same as `routes.middleware`, e.g. `bifrost-tinyauth@kubernetescrd` |
| `quota-service.ingress.{app,ui}.hosts[0].host` / `.tls[0]` | Sextant host and TLS Secret (default `quota.homelab.jonmast.com` / `quota-tls`). Overriding a list replaces it, so set the host and TLS lists of both Ingresses. |
| `quota-service.controllers.quota-service.containers.app.env.BIFROST_DASHBOARD_URL` | The Gateway dashboard Sextant's UI links to (default `https://bifrost.homelab.jonmast.com`). Keep it in sync with `routes.host`; CI checks they agree. |
| `quota-service.controllers.quota-service.containers.app.env.PUBLIC_URL` | Sextant as a browser reaches it (default `https://quota.homelab.jonmast.com`), for the Claude Login page link in warnings. Keep it in sync with the Sextant host; CI checks they agree. |
| `quota-service.controllers.quota-service.containers.app.image.tag` | Sextant image, normally left as released |
| `bifrost.bifrost.plugins.custom` | Plugins to enable: `{name: <dir>, enabled: true, path: /app/plugins/<dir>.so, config: {}}`. Each `path` must exist in the image; CI checks this. `pocket-id` takes the config in [its section](#pocket-id-sign-in-plugin). |

## Blood Meridian

[Blood Meridian](../../blood-meridian/README.md) is the Claude-subscription Upstream, a reimplementation of Meridian that keeps one Claude Code process per session ([ADR 0010](../../docs/adr/0010-blood-meridian-one-claude-code-process-per-session.md)). It replaced the Node Meridian this chart used to run (see [Upgrading](#upgrading-from-a-release-with-meridian)).

- `ghcr.io/jonmast/blood-meridian:dev` (stamped at release), a 1-replica `Recreate` Deployment behind a ClusterIP Service `blood-meridian` on port 3456, with no Ingress, and a 1Gi RWO PVC `blood-meridian` at `$HOME` (`/home/claude`), deleted with the release.
- `MERIDIAN_PROFILES`, one setup-token profile from `meridian-claude-token`, `MERIDIAN_API_KEY` from `meridian-api-key`, `MERIDIAN_MODELS_API_KEY` from `bifrost-secrets` key `anthropic_api_key` (the same key the Gateway's `anthropic-api` provider uses), and `MERIDIAN_RETENTION_DAYS=30`. The model catalog comes from Anthropic's Models API with that key, falling back to the built-in list if the API fails; without the key it probes the Claude Code CLI as before. Retention and the prompt scrubs are built in, so there is no sidecar and no `MERIDIAN_PLUGINS`. `MERIDIAN_MAX_CONCURRENT` is unset (10), so at most 10 Claude Code processes stay warm.
- Startup, liveness and readiness probes on `GET /health`. The startup probe allows 60 s (30 × 2 s); liveness restarts it only after 6 misses of 5 s, since a restart drops every warm session. `terminationGracePeriodSeconds: 45`, above its 30 s drain of in-flight turns.
- Requests 100m CPU and 1Gi memory, limit 5Gi: the server is about 5 MB and each warm Claude Code process about 200 MB.
- Hermes must send a session id (`session_affinity_header: x-session-id` on its `bifrost-claude` provider entry): Blood Meridian answers `400` to a request without one.

The Gateway's `anthropic` provider and Sextant's telemetry reads call the `anthropic-upstream` Service, which always selects Blood Meridian's pods. `bloodMeridian.enabled` stays `true`: turned off, that Service selects nothing, every Claude request fails, and the PVC is deleted with every transcript on it.

**Restarts are outages.** Blood Meridian is one replica with `Recreate` and an RWO PVC, so any restart of its pod (a new image, a values change to it, a node drain) stops it before the new pod starts. Requests fail until the new pod is Ready, and every session replays or forks from disk once afterwards.

**Sextant's telemetry** reads Blood Meridian's in-memory buffers: the last 1000 requests and 500 log entries since its pod started.

**After the Service's pods change** (as in the upgrade from Meridian), restart the Gateway and Sextant. Clients keep their open connections: Bifrost reuses an upstream connection for up to about 5 minutes and Sextant's Go client for about 90 s.

```sh
kubectl -n bifrost rollout restart deployment/bifrost-meridian deployment/quota-service
```

(`bifrost-meridian` is the Gateway's Deployment, named after the release.)

## Pocket ID sign-in Plugin

`pocket-id` is built into the image and off by default. It runs in Bifrost's pre-auth phase on every inference request: when `Authorization: Bearer` or `x-api-key` carries a Pocket ID access token (a JWT: three dot-separated segments, not starting `sk-bf-`), it checks the RS256 signature against the issuer's JWKS, `iss`, `aud`, `exp`/`nbf` and a `client_id` that appears in the mappings, then swaps the token for the Virtual Key mapped to that user and client: it sets `x-bf-vk` to the key's value and blanks both token headers, so Bifrost authenticates, logs and governs the request as for a pasted key and the token never reaches an Upstream. An invalid token gets 401, a valid token with no mapping or with a mapped Virtual Key that is missing or inactive gets 403, and an unreachable issuer or management API gets 503; each rejection is logged with its reason and the token's `sub` and `client_id`, never the token. Requests without a Pocket ID token pass through untouched, so pasted Virtual Keys keep working.

The Plugin caches what it learns, so a request with a token it has already checked costs one hash and one map lookup:

- Checked tokens are cached by hash until they expire, up to 4096 of them, so a repeat request makes no call to Pocket ID or the management API.
- The JWKS is cached and refreshed hourly, and refetched sooner when a token names an unknown `kid`; a failed fetch isn't retried for 30 seconds. While Pocket ID is down, checked tokens and new tokens signed with cached keys keep working.
- Virtual Key values are cached by name. A 401 or 403 from Bifrost drops that value, so a deleted or deactivated key is refused once by Bifrost and then by the Plugin after one refetch, and a value Bifrost keeps refusing costs at most one recheck per key every 30 seconds while it stays valid. A renamed key is noticed when Bifrost resolves the value under its new name, so the next request is refused after one refetch.

| Config | Meaning | Default |
|---|---|---|
| `issuer` | Pocket ID URL. Its discovery document (`/.well-known/openid-configuration`) supplies the JWKS; a token's `iss` must equal it exactly. | required |
| `audience` | The Gateway's Pocket ID API resource; a token's `aud` must contain it. | required |
| `mappings` | What to swap. At least one entry, unless `auto_create` is set. | required without `auto_create` |
| `mappings[].subject` | The user's Pocket ID `sub`, which never changes. A `(subject, client_id)` pair may appear once. | required |
| `mappings[].client_id` | The Pocket ID client, one per Client Plugin | required |
| `mappings[].virtual_key` | The mapped Virtual Key's **name**, as created in the dashboard | required |
| `mappings[].label` | Free text, for readability | `""` |
| `gateway_url` | The Gateway's address for management-API calls | `http://127.0.0.1:$APP_PORT`, `http://127.0.0.1:8080` when `APP_PORT` is unset |
| `auto_create.template` | Name of the Virtual Key each auto-created key copies | required with `auto_create` |
| `auto_create.clients[].client_id` | A Pocket ID client whose users get keys created on first use | required |
| `auto_create.clients[].name` | That client's name in the keys' names, e.g. `Pi` | required |
| `auto_create.max_machines` | Most keys one user may have for one client, deactivated ones included | `20` |

Overriding `plugins.custom` replaces the whole list, so copy any other entries you have:

```yaml
bifrost:
  bifrost:
    plugins:
      custom:
        - name: pocket-id
          enabled: true
          path: /app/plugins/pocket-id.so
          config:
            issuer: https://id.jonmast.com
            audience: https://bifrost.homelab.jonmast.com
            mappings:
              - subject: 00000000-0000-0000-0000-000000000001
                client_id: 00000000-0000-0000-0000-000000000002
                virtual_key: jon-opencode
                label: Jon, OpenCode
```

It needs no new Secret: it reuses `BIFROST_SETUP_TOKEN` from `bifrost-setup-token` to resolve Virtual Key values by name through the Gateway's management API, and its `Init` fails if that variable is unset. Bifrost stops accepting the setup token once dashboard auth is on, so then every swap gets a 503. With the Plugin on, every JWT in those two headers must be a Pocket ID token, so a client can't pass its own JWT-shaped provider credential (a ChatGPT token on `/chatgpt_passthrough`, say). `bifrost-inference` stays without forward-auth, since the Gateway checks the token. See [ADR 0007](../../docs/adr/0007-pocket-id-token-swapped-for-virtual-key-in-plugin.md).

### Auto-created Virtual Keys

With `auto_create`, a user of a listed client needs no mapping: the first request from each machine creates a Virtual Key named `<username> <client name> <machine>`, such as `jonmast Pi theseus`, so the Gateway's logs and governance tell machines apart. The Client Plugins send the machine as `x-bifrost-machine`: the hostname by default, or their `machine` option. A request without the header gets `<username> <client name>`. The username is the user's Pocket ID `preferred_username`, read once per user from Pocket ID's userinfo endpoint with the request's token, or the `sub` when it has none. A mapping for the user and client wins, and then the machine is ignored.

```yaml
          config:
            issuer: https://id.jonmast.com
            audience: https://bifrost.homelab.jonmast.com
            auto_create:
              template: Pocket ID template
              clients:
                - client_id: 432b337d-2b69-44b0-9bf2-462f7d455771
                  name: Pi
                - client_id: a4af4108-1656-4643-8233-5d4097c2df62
                  name: OpenCode
```

- A new key copies the template's providers, allowed and blocked models, provider keys, team and customer. It doesn't copy budgets, rate limits, MCP or agent grants: a copied budget would be one more budget per machine. Put limits on a team and assign the template to it, so every key shares them.
- An existing key with the name is used as is, so you can create one in the dashboard first. A deactivated one gets 403 and isn't replaced. Deleting a key lets the machine's next request create it again.
- A user with `max_machines` keys for a client gets 403 on a new machine until one is deleted. The machine name is the client's word, so this caps what a misbehaving client, or a container with a random hostname, can create.
- A machine that isn't a DNS label (lowercase letters, digits and hyphens, at most 63) gets 400. A missing template, an unreachable userinfo endpoint or a failed create gets 503.
- Creating keys uses the same setup token the lookups do.

See [ADR 0008](../../docs/adr/0008-pocket-id-plugin-auto-creates-a-virtual-key-per-machine.md).

## Secrets

The chart creates no Secrets. `k8s-conf` provides these in the release namespace. The names are the defaults; each can be overridden where noted.

| Secret | Keys | Used for | Override |
|---|---|---|---|
| `bifrost-secrets` | `encryption_key` | Gateway `encryption_key` (`env.BIFROST_ENCRYPTION_KEY`) | `bifrost.bifrost.encryptionKeySecret` |
| | `opencode_go_api_key` | OpenCode Go API key: the Gateway's `opencode-go` provider (`env.OPENCODE_GO_API_KEY`) and Sextant (`OPENCODE_GO_API_KEY`) | `bifrost.bifrost.providerSecrets.opencode-go.{existingSecret,key}`; the Sextant env |
| | `anthropic_api_key` | Anthropic API key: the Gateway's `anthropic-api` provider (`env.ANTHROPIC_API_KEY`) and Blood Meridian's model catalog (`MERIDIAN_MODELS_API_KEY`, Anthropic's Models API) | `bifrost.bifrost.providerSecrets.anthropic-api.{existingSecret,key}`; the Blood Meridian env |
| | `github_copilot_token` | GitHub Copilot token (`ghu_…` sign-in token or PAT with **Copilot Requests**): the Gateway's `github-copilot` provider (`env.GITHUB_COPILOT_TOKEN`) and Sextant's copilot Upstream (`COPILOT_TOKEN`). **Add this key before upgrading:** both pods fail to start while the Secret key is missing. | `bifrost.bifrost.providerSecrets.github-copilot.{existingSecret,key}`; the Sextant env |
| | `minio_access_key_id`, `minio_secret_access_key` | MinIO credentials (`env.BIFROST_OBJECT_STORAGE_*`) | `bifrost.storage.logsStore.objectStorage.{existingSecret,accessKeyIdKey,secretAccessKeyKey}` |
| `bifrost-postgres-credentials` | `password` | Gateway role password, for the Gateway (`env.BIFROST_POSTGRES_PASSWORD`) and postgres-init | `bifrost.postgresql.external.{existingSecret,passwordKey}` and the init container |
| | `session-token`, `role-arn` | Optional upstream references; leave absent for MinIO | |
| `bifrost-phoenix-key` | `authorization` | Phoenix OTLP auth header value, `Bearer <key>` (`env.PHOENIX_OTLP_AUTH`) | `bifrost.bifrost.providerSecrets.phoenix.{existingSecret,key}` |
| `bifrost-setup-token` | `token` | The Gateway's OSS setup token (`env.BIFROST_SETUP_TOKEN`), which unlocks its management API while dashboard auth is off: typed into the dashboard's setup screen, and sent by Sextant (`BIFROST_SETUP_TOKEN`) | `bifrost.bifrost.providerSecrets.setup.{existingSecret,key}` and the Sextant env |
| `quota-postgres-credentials` | `username`, `password` | Sextant's role (`PGUSER`, `PGPASSWORD`); database `quota`, created with the role by `k8s-conf`'s postgres-init | the Sextant env |
| `meridian-api-key` | `api-key` | Shared Blood Meridian secret: its `MERIDIAN_API_KEY`, the Gateway's `anthropic` key (`env.MERIDIAN_API_KEY`), and the Sextant → Blood Meridian hop (`/telemetry/*`) | `bifrost.bifrost.providerSecrets.anthropic`, the Blood Meridian container env and the Sextant env |
| `meridian-claude-token` | `token` | Claude token from `claude setup-token`, Blood Meridian's one `MERIDIAN_PROFILES` profile, for inference. Rotation: [runbook](../../docs/runbooks/meridian-token-rotation.md). Claude Quota uses a separate Claude Login that Sextant holds, not a Secret: [runbook](../../docs/runbooks/claude-login.md) | the Blood Meridian container env |
| `postgres-superuser` | `username`, `password` | Postgres superuser for postgres-init, reflected from the CNPG namespace | the init container |

## Checks

```sh
scripts/check-chart.sh <image> [values.yaml...]
```

Builds dependencies, lints, renders with `ci/site-values.yaml`, validates with kubeconform and asserts that the Gateway runs `<image>`, every enabled Plugin exists in it, no Secret is rendered, Blood Meridian's PVC is the only volume, every Secret reference uses a name above, the `otel` plugin config and its auth Secret are as described, Virtual Keys are enforced with none rendered, both Gateway Ingresses route as described, the Gateway and Sextant share the setup token, Sextant runs `$QUOTA_IMAGE` (if set), reads the Secrets above and the Gateway's Service and dashboard, names its own host as `PUBLIC_URL`, probes `/healthz`, and its two Ingresses route as described (and the chart won't render the UI one without a middleware), Blood Meridian is as described above and runs `$BLOOD_MERIDIAN_IMAGE` (if set; always a `ghcr.io/jonmast/blood-meridian` image), and the Gateway and Sextant call `anthropic-upstream`, which selects Blood Meridian. CI runs it against the locally built image with `ci/plugins-values.yaml`, which enables the canary and `pocket-id`. Needs helm, kubeconform, docker and mikefarah `yq` v4.
