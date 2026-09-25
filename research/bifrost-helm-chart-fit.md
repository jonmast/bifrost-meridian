# Research: Upstream Bifrost Helm chart fit

Ticket: [#6](https://github.com/jonmast/bifrost-meridian/issues/6) (part of map #1). It feeds #12, which decides the chart shape. This note covers facts and trade-offs only. It makes no decision.

**Sources read on 2026-09-24:**

- Chart source: `maximhq/bifrost@cefde78` (`main`), [`helm-charts/bifrost/`](https://github.com/maximhq/bifrost/tree/main/helm-charts/bifrost). Files read: [`Chart.yaml`](https://github.com/maximhq/bifrost/blob/main/helm-charts/bifrost/Chart.yaml), [`values.yaml`](https://github.com/maximhq/bifrost/blob/main/helm-charts/bifrost/values.yaml), [`values.schema.json`](https://github.com/maximhq/bifrost/blob/main/helm-charts/bifrost/values.schema.json), and [`templates/`](https://github.com/maximhq/bifrost/tree/main/helm-charts/bifrost/templates).
- Release pipeline: [`.github/workflows/helm-release.yml`](https://github.com/maximhq/bifrost/blob/main/.github/workflows/helm-release.yml).
- Published repo index: <https://maximhq.github.io/bifrost/helm-charts/index.yaml>. The chart is also published as OCI at `oci://ghcr.io/maximhq/helm-charts/bifrost`.
- Plugin download code: [`framework/plugins/utils.go`](https://github.com/maximhq/bifrost/blob/main/framework/plugins/utils.go) and [`transports/bifrost-http/lib/config.go`](https://github.com/maximhq/bifrost/blob/main/transports/bifrost-http/lib/config.go).
- Image: [`transports/Dockerfile`](https://github.com/maximhq/bifrost/blob/main/transports/Dockerfile).
- Cluster: `~/k8s-conf`, specifically `sources/`, `apps/llm-wake-proxy`, `apps/cliproxyapi`, and `infrastructure/traefik/routes`.
- Empirical check: I ran `helm template` against `oci://ghcr.io/maximhq/helm-charts/bifrost --version 2.1.43` with the probe values described below.

## Short answer

The official chart can serve as a subchart (or as a direct HelmRelease) **without a fork**. Everything the ticket asked about is either supported or can be worked around from outside the chart. Three gaps have to be handled outside it:

1. The chart has **no Gateway API (`HTTPRoute`) template**. It only renders `Ingress`.
2. The chart **always generates `config.json` from values** into its own ConfigMap. You can't point it at your own ConfigMap or Secret. Secrets stay out of it through `env.VAR` references.
3. The chart has **no `extraObjects`/extra-manifests hook**, so it can't deploy Meridian or other extra resources.

Chart releases do **not** track app releases. `appVersion` is stuck at `1.5.12`, while the app is at `transports/v2.2.3`. `image.tag` is required and has no default.

## Findings

### Packaging and consumption

- The chart is `name: bifrost`, `version: 2.1.43`, `appVersion: "1.5.12"`, `type: application`, `apiVersion: v2` ([Chart.yaml](https://github.com/maximhq/bifrost/blob/main/helm-charts/bifrost/Chart.yaml)).
- It is published in two places ([helm-release.yml](https://github.com/maximhq/bifrost/blob/main/.github/workflows/helm-release.yml)):
  - An HTTP repo at `https://maximhq.github.io/bifrost/helm-charts`. The index links to GitHub release assets named `helm-chart-v<ver>/bifrost-<ver>.tgz`.
  - OCI at `oci://ghcr.io/maximhq/helm-charts`. I verified this with `helm show chart`, which returned digest `sha256:93e75981…`.
- Either source works for Flux: a `HelmRepository` (HTTP or `type: oci`) or a `Chart.yaml` `dependencies:` entry. The cluster already uses OCI HelmRepositories (`sources/gabe465.yaml`, `sources/arize.yaml`) and GitRepository path charts (`sources/llm-wake-proxy.yaml` plus `apps/llm-wake-proxy/release.yaml` with `reconcileStrategy: Revision`).
- `helm-charts/index.yaml` in `main` is stale: its newest entry is 2.1.29. The **gh-pages index is authoritative**; its newest entry is 2.1.43, created 2026-09-23.

### Chart version vs app version (the stale `appVersion`)

- Every push to `main` that touches `helm-charts/bifrost/**` runs the release workflow. It publishes whatever `version:` Chart.yaml holds, and only when the GitHub release `helm-chart-v<ver>` doesn't exist yet. Nothing ties the chart version to an app tag ([helm-release.yml](https://github.com/maximhq/bifrost/blob/main/.github/workflows/helm-release.yml)).
- In the published index, the last 20 chart versions (2.1.23 → 2.1.43, June to September 2026) all carry `appVersion: 1.5.12`. `transports/v1.5.12` was published on 2026-06-12. The app has since moved to `transports/v2.2.3` (2026-09-24, from `gh release list -R maximhq/bifrost`). The chart version numbers (2.1.x) and the app version numbers (2.2.x) are independent series.
- `image.tag` defaults to `""`. The Deployment and StatefulSet templates `fail` when it is empty ([deployment.yaml](https://github.com/maximhq/bifrost/blob/main/helm-charts/bifrost/templates/deployment.yaml)). **`appVersion` is never used to pick the image**, so staleness is cosmetic as long as we always set a tag.
- The chart tracks **`main`'s config schema**, not a tagged release. CI runs `validate-helm-config-fields.sh` and `validate-schema-sync.sh`, which check Go ↔ `config.schema.json` ↔ chart. Two consequences:
  - A new chart can emit or validate fields that an older pinned image doesn't know.
  - Upgrading the chart and upgrading the image are two separate compatibility steps. There is no published chart-to-app compatibility matrix.
- Release cadence: roughly weekly, sometimes several releases a day.

### Custom image override

- `image.repository`, `image.tag`, `image.pullPolicy` and `imagePullSecrets` are all plain values. The template renders `"{{ .Values.image.repository }}:{{ .Values.image.tag }}"`, so `ghcr.io/jonmast/bifrost:<tag>` works. The probe rendered `image: "ghcr.io/jonmast/bifrost:v2.2.3-plugins"`.
- The chart assumes the upstream image layout:
  - It sets env vars `APP_DIR` (default `/app/data`), `APP_PORT`, `APP_HOST`, `LOG_LEVEL` and `LOG_STYLE`.
  - It mounts `config.json` at `{{appDir}}/config.json`.
  - Its default security context is `runAsUser: 1000`, `fsGroup: 1000`, `runAsNonRoot: true`.
- The upstream Dockerfile matches those assumptions: `USER 1000:0`, `APP_DIR=/app/data`, `ENTRYPOINT ["/app/docker-entrypoint.sh"]` ([Dockerfile](https://github.com/maximhq/bifrost/blob/main/transports/Dockerfile)). A custom Plugin-capable image has to keep that contract, or override `bifrost.appDir` and the security contexts.

### Config: file-only, from a ConfigMap or Secret?

- `templates/configmap.yaml` always renders `<fullname>-config` with `config.json` built by the `bifrost.config` helper, a ~1,800-line values → JSON translator in `_helpers.tpl`. The Deployment and StatefulSet always mount it read-only via `subPath`.
- **There is no `existingConfigMap` or `existingSecret` value for `config.json`.** Mounting our own file over the same path would collide with the chart's mount.
- The ways around this:
  - **Values drive `config.json`**, with every secret written as `env.VAR_NAME`. That env syntax is documented in `values.yaml` for provider keys, and the chart itself rewrites auth, MCP and similar fields to `env.BIFROST_*`.
  - The pod-template annotation `checksum/config` rolls pods whenever the rendered config changes.
  - `bifrost.sourceOfTruth: "config.json"` makes file sections authoritative and prunes DB-only rows on startup. The default is `split`, which merges file and DB. The helper validates the allowed values.
  - `volumes`, `volumeMounts`, `env`, `extraEnv`, `envFrom` and `initContainers` are free-form escape hatches. For example, an init container could build config elsewhere, but the app still reads `{{appDir}}/config.json`.
- The rendered config is sent through `values.schema.json`. That schema is strict: in the probe, `providers.*.keys[].weight` was *required* even though the helper defaults it. Any field we need has to exist in the chart schema, or it can't be expressed.

### `existingSecret` support (provider keys and others)

- **Provider keys:** `bifrost.providerSecrets.<name>: {existingSecret, key, envVar}` injects `envVar` via `secretKeyRef`. You then reference it as `value: "env.<envVar>"` in `bifrost.providers.<name>.keys[]`. Verified: the probe injected `MERIDIAN_KEY` from `bifrost-secrets`.
- **Other `existingSecret`/`secretRef` hooks:**
  - `bifrost.encryptionKeySecret` → `BIFROST_ENCRYPTION_KEY`
  - `bifrost.authConfig.existingSecret` and `governance.authConfig.existingSecret` → `BIFROST_ADMIN_USERNAME` / `BIFROST_ADMIN_PASSWORD`
  - Postgres, logs-Postgres, Redis, Weaviate, Qdrant and Pinecone `existingSecret`
  - Object-storage `existingSecret`
  - `plugins.maxim.secretRef` and `plugins.semanticCache.secretRef`
  - MCP `clientConfigs[].secretRef`
- **Secrets the chart creates itself:** only `templates/secrets.yaml`, and only for the *bundled* Postgres without `auth.existingSecret`, or bundled Redis with auth. With sqlite and neither bundled store, the chart creates no Secret. The probe rendered none. That satisfies the map's "charts create no secrets" rule, **as long as nobody puts literal secrets in values**. Literal values like `encryptionKey` or `adminPassword` land in the ConfigMap.
- **Generic secret injection** is possible through `envFrom` and `env` (raw `valueFrom`).

### Gateway API / HTTPRoute vs Ingress

- The only exposure templates are `service.yaml`, `service-headless.yaml` (cluster mode) and `ingress.yaml`. `ingress.yaml` accepts either the legacy single form or a named map of Ingresses. `grep -i httproute` finds nothing in the templates or values. **There is no HTTPRoute support.**
- In the cluster, Gateway API routes (`infrastructure/traefik/routes/fluidd.yaml`) are hand-written `Gateway` + `HTTPRoute` objects with the `cert-manager.io/cluster-issuer: cf-jonmast` annotation, `gatewayClassName: traefik`. App-template releases use `Ingress` plus the same issuer annotation: `cliproxyapi`, `llm-wake-proxy`.
- Options that don't need a fork:
  - Use the chart's `ingress` values the way CPA does today.
  - Add an `HTTPRoute` (and `Gateway`) in a wrapper/umbrella chart's own templates.
  - Add it as a plain manifest in `k8s-conf`, pointing at Service `<fullname>`, port `service.port` (default 8080).

### Persistence

- `storage.mode` is `sqlite` (default) or `postgres`. Config and logs stores can be split through `storage.configStore.type` and `storage.logsStore.type`. Logs can go to Postgres, ClickHouse or object storage.
- Workload kind depends on the storage settings:

  | Settings | Workload |
  |---|---|
  | `sqlite` + `persistence.enabled` + no `existingClaim` (default) | **StatefulSet** with a `volumeClaimTemplate` (`storageClass`, `size` 10Gi, `accessMode` RWO) |
  | `sqlite` + `existingClaim` | **Deployment** mounting that claim |
  | `sqlite` without persistence | Deployment with `emptyDir` |
  | `postgres` | Deployment, no data volume |

- The probe with `storageClass: linstor-ssd-r2-v2` rendered `storageClassName: linstor-ssd-r2-v2` on the StatefulSet claim template.
- `strategy` is rendered verbatim and applies to the Deployment only; the default `{}` means RollingUpdate. With `existingClaim` on an RWO volume, the same RollingUpdate deadlock noted in `apps/cliproxyapi/release.yaml` applies unless you set `strategy: {type: Recreate}`.
- Bundled Postgres, Redis, Weaviate and Qdrant Deployments are opt-in. They are off unless enabled.

### `plugins` values and the `.so` download allowlist

- `bifrost.plugins.*` covers the built-in plugins: telemetry, logging, governance, maxim, semanticCache, otel, datadog, bigquery, kafka, pubsub, splunk. Each has `enabled`/`config` and an optional `version`, which is validated to 1–32767 ("bump to force DB-backed plugin config updates").
- **The `otel` plugin supports `trace_type: open_inference`**, which is relevant for Phoenix. The probe rendered it with `protocol: http`.
- `bifrost.plugins.custom[]` passes `name`, `enabled`, `path`, `version`, `config`, `placement`, `order`, `semaphore_size` and `inject_timeout` straight into `config.json` `plugins[]`. The probe rendered `{"name":"hello","enabled":true,"path":"/app/plugins/hello.so"}`. `path` can be:
  - **A local file path** baked into the image, or mounted via `volumes`/`volumeMounts`/`initContainers`.
  - **An http(s) URL.** Bifrost downloads it at startup through an SSRF-hardened client: only http/https, 5 redirects max, 120 s timeout, 200 MiB cap, written to a temp file with mode 0755 ([framework/plugins/utils.go](https://github.com/maximhq/bifrost/blob/main/framework/plugins/utils.go)).
- The client blocks loopback, private, CGNAT and link-local targets at dial time. `bifrost.server.pluginDownloadPrivateAllowlist` (hosts, IPs or CIDRs) maps to `server.plugin_download_private_allowlist`, and that is the only way to allow an in-cluster or LAN artifact host. It is "deploy-time only … never settable via the plugin admin API. Invalid entries fail server startup" ([lib/config.go](https://github.com/maximhq/bifrost/blob/main/transports/bifrost-http/lib/config.go)).
- The chart doesn't care whether the image can `dlopen`. The map's standing fact still holds: the official image cannot load `.so`, and plugins must match the toolchain, `core` version and libc. So `plugins.custom` only works together with our custom image.

### Providers (the Meridian Upstream)

- `bifrost.providers` is deep-copied into `config.json`. Only `network_config` and `keys` are normalised: `id` defaults to `name` and `weight` defaults to 1.
- `network_config.base_url` and `network_config.allow_private_network` are passed through. The second one matters for reaching an in-cluster ClusterIP Meridian.
- A custom-named provider with `custom_provider_config: {base_provider_type: anthropic}` passed schema validation and rendered. So Meridian can be modelled either as `anthropic` with a `base_url`, or as a named custom provider.

### Anything that forces a fork?

Nothing I found *forces* one. Below are the places where the chart doesn't fit our conventions, and what each costs to handle outside the chart:

| Gap | Where it hurts | Handling without a fork |
|---|---|---|
| No HTTPRoute | Gateway API routes | Wrapper templates or a `k8s-conf` manifest; or use `ingress` |
| `config.json` is always generated from values into a ConfigMap | "file-only config" from our own ConfigMap or Secret | Values-driven config + `env.VAR` secrets; optionally `sourceOfTruth: config.json` |
| Strict `values.schema.json` | Any field Bifrost accepts but the chart schema lacks can't be expressed | Wait for upstream, or fork |
| No `extraObjects` | Meridian, HTTPRoute, NetworkPolicy | An umbrella chart with its own templates, or separate releases |
| Chart tracks `main`, not app tags; stale `appVersion` | Upgrades | Pin the chart version *and* `image.tag` explicitly; test the pair together |
| Large surface: 2.6k-line helpers, 2k-line values, 6k-line schema; bundled DBs, cluster/gossip, RBAC, HPA | Review cost on each bump; unused features stay dormant | — |
| Defaults: `resources` limits 2 CPU / 2 Gi, requests 500m / 512 Mi; `enforceAuthOnInference: true`; `allowedOrigins: ["*"]`; 10Gi PVC; ServiceAccount token automount on | Needs overriding for a single-user homelab | Values |

## Trade-offs for #12 (no decision)

- **Official chart as a dependency (umbrella chart in this repo) or a direct HelmRelease.**
  - Gains: upstream keeps the values → `config.json` translation and the schema up to date with new Bifrost config fields; existingSecret hooks are already there; no templates to maintain for Bifrost itself.
  - Costs:
    - Two version axes (chart and image) that upstream doesn't coordinate.
    - HTTPRoute and Meridian live in our templates regardless.
    - Nested values (`bifrost.bifrost.providers…` under a dependency alias).
    - A weekly-ish release stream to review.
    - Schema strictness can block new fields until upstream catches up.
- **Own chart** (bjw-s app-template or hand-rolled) with a hand-written `config.json`.
  - Gains: full control of `config.json` from a ConfigMap, HTTPRoute, Meridian and the Plugin paths, matching the rest of the cluster (app-template).
  - Costs: we own the config shape and must track Bifrost config schema changes ourselves (upstream publishes `https://www.getbifrost.ai/schema`, which the chart uses as `$schema`).
- **Fork of the official chart.** Nothing here requires one. It would buy HTTPRoute and `extraObjects`, at the cost of rebasing onto a fast-moving chart.

## Probe values used

Only secret *names* are used; no secret values appear.

```yaml
image: {repository: ghcr.io/jonmast/bifrost, tag: v2.2.3-plugins}
storage:
  persistence: {storageClass: linstor-ssd-r2-v2, size: 2Gi}
bifrost:
  sourceOfTruth: config.json
  encryptionKeySecret: {name: bifrost-secrets, key: encryption-key}
  authConfig: {existingSecret: bifrost-admin, isEnabled: true}
  providers:
    anthropic:
      keys: [{name: meridian, value: env.MERIDIAN_KEY, models: ["*"], weight: 1}]
      network_config: {base_url: "http://meridian.bifrost.svc:3456", allow_private_network: true}
  providerSecrets:
    anthropic: {existingSecret: bifrost-secrets, key: meridian-key, envVar: MERIDIAN_KEY}
  plugins:
    custom:
      - {name: hello, enabled: true, path: /app/plugins/hello.so}
    otel:
      enabled: true
      config: {collector_url: "http://phoenix.phoenix.svc:6006/v1/traces", trace_type: open_inference, protocol: http}
```

`helm template` result: ServiceAccount, ConfigMap, Service, headless Service and StatefulSet. No Secret. `MERIDIAN_KEY` came from a `secretKeyRef`. The custom plugin and the otel `open_inference` plugin both appeared in `config.json`. Leaving out `weight` failed schema validation.
