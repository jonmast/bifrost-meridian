# bifrost-meridian chart

Umbrella chart for the stack. It deploys the Gateway and Meridian. The Gateway is the upstream [`bifrost` chart](https://github.com/maximhq/bifrost/tree/main/helm-charts/bifrost), unforked and pinned in `Chart.yaml`, with the wiring from ADR 0001 as defaults. Everything under `bifrost:` in `values.yaml` goes to that chart. Meridian is the bjw-s [`app-template`](https://bjw-s-labs.github.io/helm-charts/docs/app-template/) chart aliased `meridian`; everything under `meridian:` goes to it.

`version` stays `0.0.0` on `main`; releases stamp it from the tag (ADR 0002).

## Defaults

- Config store and log store on external Postgres, so it renders a Deployment with no PVC. Each pool is capped at 10 open / 2 idle connections.
- Log bodies go to MinIO (`object_storage` type `s3`, `force_path_style: true`). Content logging is on. `client.log_retention_days: 30`. Bifrost's cleaner may not delete bucket objects, so the bucket also needs a lifecycle rule.
- `source_of_truth: "config.json"`. Built-in admin auth is off.
- A `postgres-init` init container (`ghcr.io/onedr0p/postgres-init:16`) creates the Gateway's role and database.
- Image `ghcr.io/jonmast/bifrost-with-plugins:dev`, stamped at release.
- No Plugins enabled (`bifrost.bifrost.plugins.custom: []`). The image ships the hello-world canary, which stays off.
- Meridian takes the Gateway's `anthropic` provider slot: one key `env.MERIDIAN_API_KEY` for models `*`, `base_url` `http://meridian:3456`, `allow_private_network: true` (without it the Gateway returns a bare 502) and a 600 s request timeout. Clients send Claude requests to `/anthropic_passthrough` with unprefixed model IDs.
- `client.header_filter_config.allowlist` is `user-agent`, `x-meridian-agent`, `anthropic-beta`, `x-request-id` the canary header `x-bifrost-meridian-canary`, and `x-opencode-session`, `x-opencode-request`, `x-opencode-client` and `x-opencode-project`. A set allowlist drops every header it doesn't list on the `/v1` inference routes. Bifrost doesn't apply it to `/anthropic_passthrough`: there every client header reaches Meridian except the client's credentials (`x-api-key`, `api-key`, non-OAuth `authorization`), `x-bf-*`, cookies and hop-by-hop headers. That pass-everything behaviour is accepted for now ([#65](https://github.com/jonmast/bifrost-meridian/issues/65)).
- Meridian (`ghcr.io/rynfar/meridian`, pinned `tag@sha256`) runs as a 1-replica `Recreate` Deployment behind a ClusterIP Service named `meridian` on port 3456, with no Ingress. A 1Gi PVC named `meridian` is mounted at `$HOME` (`/home/claude`: `.claude`, `.config/meridian`, `.cache/meridian`). It has no `helm.sh/resource-policy: keep`, so uninstalling the release deletes it. `MERIDIAN_HOST_ID` is fixed to `meridian`.
- A `retention` sidecar in the Meridian pod runs `files/meridian-retention.mjs` daily. It deletes SDK transcripts (files under `.claude/projects` and each profile's `projects`) and session-map entries (`.cache/meridian/sessions.json`) untouched for 30 days. It is not a CronJob because the volume is RWO. It rewrites the session map under Meridian's own lock and skips the map when Meridian holds the lock. Test it with `node --test charts/bifrost-meridian/files/meridian-retention.test.mjs`.
- Bifrost's built-in `otel` plugin traces every request to Phoenix over OTLP/HTTP: trace type `genai_extension`, header `x-project-name: bifrost`, `Authorization` from `env.PHOENIX_OTLP_AUTH`, traces grouped by session (`x-bf-session-id`). All `plugin.*` spans and overhead spans are dropped. No sampling or redaction. Passthrough spans carry session, latency, cost and request id, but no prompts, tools or tokens.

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
| `meridian.persistence.home.storageClass` | Storage class for Meridian's 1Gi `$HOME` PVC (default `""`, the cluster default) |
| `bifrost.image.repository` / `.tag` | Gateway image, normally left as released |
| `bifrost.bifrost.plugins.custom` | Plugins to enable: `{name: <dir>, enabled: true, path: /app/plugins/<dir>.so, config: {}}`. Each `path` must exist in the image; CI checks this. |

## Secrets

The chart creates no Secrets. `k8s-conf` provides these in the release namespace. The names are the defaults; each can be overridden where noted.

| Secret | Keys | Used for | Override |
|---|---|---|---|
| `bifrost-secrets` | `encryption_key` | Gateway `encryption_key` (`env.BIFROST_ENCRYPTION_KEY`) | `bifrost.bifrost.encryptionKeySecret` |
| | `minio_access_key_id`, `minio_secret_access_key` | MinIO credentials (`env.BIFROST_OBJECT_STORAGE_*`) | `bifrost.storage.logsStore.objectStorage.{existingSecret,accessKeyIdKey,secretAccessKeyKey}` |
| `bifrost-postgres-credentials` | `password` | Gateway role password, for the Gateway (`env.BIFROST_POSTGRES_PASSWORD`) and postgres-init | `bifrost.postgresql.external.{existingSecret,passwordKey}` and the init container |
| | `session-token`, `role-arn` | Optional upstream references; leave absent for MinIO | |
| `bifrost-phoenix-key` | `authorization` | Phoenix OTLP auth header value, `Bearer <key>` (`env.PHOENIX_OTLP_AUTH`) | `bifrost.bifrost.providerSecrets.phoenix.{existingSecret,key}` |
| `meridian-api-key` | `api-key` | Shared secret between the Gateway and Meridian: Meridian's `MERIDIAN_API_KEY`, and the Gateway's `anthropic` key (`env.MERIDIAN_API_KEY`) | `bifrost.bifrost.providerSecrets.anthropic` and the Meridian container env |
| `meridian-claude-token` | `token` | Claude token from `claude setup-token`, Meridian's one `MERIDIAN_PROFILES` profile. Rotation: [runbook](../../docs/runbooks/meridian-token-rotation.md) | the Meridian container env |
| `postgres-superuser` | `username`, `password` | Postgres superuser for postgres-init, reflected from the CNPG namespace | the init container |

## Checks

```sh
scripts/check-chart.sh <image> [values.yaml...]
```

Builds dependencies, lints, renders with `ci/site-values.yaml`, validates with kubeconform and asserts that the Gateway runs `<image>`, every enabled Plugin exists in it, no Secret is rendered, Meridian's PVC is the only volume, every Secret reference uses a name above, and the `otel` plugin config and its auth Secret are as described. CI runs it against the locally built image with `ci/plugins-values.yaml`, which enables the canary. Needs helm, kubeconform, docker and mikefarah `yq` v4.
