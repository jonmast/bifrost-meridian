# bifrost-meridian

Gateway image: Bifrost (the `bifrost/` submodule, pinned at a stable `transports/vX.Y.Z` tag) with this repo's Plugins built in. See `CONTEXT.md` for terms.

## Layout

- `bifrost/`: Bifrost source, a submodule. Clone with `--recurse-submodules`.
- `plugins/`: one Go module holding every Plugin. Each `plugins/<name>/` is a thin `main` package, built into `/app/plugins/<name>.so`. Its logic lives in `plugins/internal/<name>/`. `plugins/internal/testutil` has fake `core/schemas` builders for tests.
- `e2e/`: the e2e harness, a separate Go module outside the workspace (see below).
- `go.work`: joins `bifrost/transports` and `plugins`.
- `charts/bifrost-meridian/`: the umbrella chart. See its README for values and required Secrets.
- `quota-service/`: the Quota Service, a separate Go module deliberately outside `go.work`, with its own `Dockerfile` (`ghcr.io/jonmast/quota-service`). See `quota-service/README.md`.
- `meridian/`: the Meridian image (`ghcr.io/jonmast/meridian`): upstream's pinned image plus `patch-subagent-cache-ttl.mjs`, which gives subagent requests a 5m prompt cache TTL (ADR 0003). When a Meridian bump moves the patched line, the image build fails; update the anchor in the script.
- `Dockerfile`: Bifrost's transports Dockerfile, linked dynamically so it can load Plugins.
- `client-plugin/`: the OpenCode Client Plugin (TS/Bun). See `client-plugin/README.md` to install and configure it.

## Adding a Plugin

Create `plugins/<name>/main.go` (a `main` package; `GetName()` must return `<name>`) and `plugins/internal/<name>/`. Every directory under `plugins/` except `internal/` must be a Plugin. CI builds it, loads it and fails if it isn't `active`.

## Checks

These run in CI via `.github/workflows/shared-checks.yml`:

```sh
(cd plugins && go test ./...)
scripts/check-drift.sh      # the workspace must not change any version transports resolves on its own
docker build --build-arg BIFROST_VERSION=2.2.3 -t bifrost-meridian:dev .
scripts/smoke-test.sh bifrost-meridian:dev
scripts/check-chart.sh bifrost-meridian:dev charts/bifrost-meridian/ci/plugins-values.yaml
(cd client-plugin && bun install --frozen-lockfile && bun run typecheck && bun test ./src)
(cd quota-service && GOWORK=off go test ./...)   # needs Docker for a Postgres testcontainer
docker build -t quota-service:dev quota-service
node --test meridian/patch-subagent-cache-ttl.test.mjs
docker build -t meridian:dev meridian
scripts/smoke-test-meridian.sh meridian:dev   # fake Claude CLI; checks each request's CLI env
helm dependency build charts/bifrost-meridian
(cd e2e && go test -tags e2e ./...)
```

If the drift check fails, pin the Plugins module's dependencies to the versions in `bifrost/transports/go.mod`.

## E2E tests

`e2e/` boots the built Gateway image with the `config.json` that `helm template` renders from the chart defaults. Only site endpoints are overridden (`e2e/testdata/site-values.yaml.tmpl`). Throwaway Postgres and MinIO containers stand in for CNPG and MinIO; in-process stub Upstreams stand in for the real Upstreams. Required Secret references get random values, as if `k8s-conf` had created them. Nothing reaches the network beyond pulling container images, and the harness enforces it:

- Every provider the chart enables by default gets a stub (`e2e.DefaultUpstreams`), wired in `site-values.yaml.tmpl`. Start fails if any rendered provider's `base_url` isn't a stub; a new default provider needs an entry in both places.
- getbifrost.ai's pricing, model parameter and MCP catalog feeds are served by a harness stub.
- The Gateway's `HTTP(S)_PROXY` points at an egress guard that refuses every request, with harness containers and stubs exempt. A test fails if the guard saw any request.

- `E2E_IMAGE` picks the image (default `bifrost-meridian:dev`), `E2E_CHART` the chart directory (default `../charts/bifrost-meridian`, relative to `e2e/`).
- Needs Docker or Podman. For rootless Podman: `DOCKER_HOST=unix://$XDG_RUNTIME_DIR/podman/podman.sock TESTCONTAINERS_RYUK_DISABLED=true`.

To add a test, call `e2e.Start` with the stub Upstreams it needs and any test-only values templates. Templates reach a stub with `{{ upstream "<name>" }}`. Assert on `Upstream(name).Requests()`, and use `CreateVirtualKey` plus `NewRequest`/`Do` for authenticated requests.

## Releasing

Push a `vX.Y.Z` tag. `.github/workflows/release.yml` publishes the Gateway, Quota Service and Meridian images, the chart and the Client Plugin at exactly that version. See `docs/runbooks/release.md`.

## Bumping Bifrost

`make bump-bifrost [TAG=transports/vX.Y.Z]` (default: newest stable tag) moves the `bifrost/` submodule, the Plugins module's `core`, the chart's `appVersion` and its upstream `bifrost` chart dependency (to the newest published version) in one change. Running it twice changes nothing. Needs go, helm and mikefarah yq v4.

The script doesn't touch the root `Dockerfile`'s base images (node, golang, alpine), and Renovate ignores them. When bumping, re-sync them with upstream's `bifrost/transports/Dockerfile` by hand, keeping the digests pinned.

`.github/workflows/bump-bifrost.yml` runs it weekly, keeps one rolling PR on `bot/bifrost-bump` and dispatches `ci.yml` there. If the chart has moved ahead of the release's config schema, CI fails and the PR is fixed by hand. Merging releases nothing.
