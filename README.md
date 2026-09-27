# bifrost-meridian

Gateway image: Bifrost (the `bifrost/` submodule, pinned at a stable `transports/vX.Y.Z` tag) with this repo's Plugins built in. See `CONTEXT.md` for terms.

## Layout

- `bifrost/`: Bifrost source, a submodule. Clone with `--recurse-submodules`.
- `plugins/`: one Go module holding every Plugin. Each `plugins/<name>/` is a thin `main` package, built into `/app/plugins/<name>.so`. Its logic lives in `plugins/internal/<name>/`. `plugins/internal/testutil` has fake `core/schemas` builders for tests.
- `go.work`: joins `bifrost/transports` and `plugins`.
- `charts/bifrost-meridian/`: the umbrella chart. See its README for values and required Secrets.
- `quota-service/`: the Quota Service, a separate Go module deliberately outside `go.work`, with its own `Dockerfile` (`ghcr.io/jonmast/quota-service`). See `quota-service/README.md`.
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
```

If the drift check fails, pin the Plugins module's dependencies to the versions in `bifrost/transports/go.mod`.
