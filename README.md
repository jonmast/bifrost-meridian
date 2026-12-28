# bifrost-meridian

Gateway image: Bifrost (the `bifrost/` submodule, pinned at a stable `transports/vX.Y.Z` tag) with this repo's Plugins built in. See `CONTEXT.md` for terms.

## Layout

- `bifrost/`: Bifrost source, a submodule. Clone with `--recurse-submodules`.
- `plugins/`: one Go module holding every Plugin. Each `plugins/<name>/` is a thin `main` package, built into `/app/plugins/<name>.so`. Its logic lives in `plugins/internal/<name>/`. `plugins/internal/testutil` has fake `core/schemas` builders for tests.
- `e2e/`: the e2e harness, a separate Go module outside the workspace (see below).
- `go.work`: joins `bifrost/transports` and `plugins`.
- `charts/bifrost-meridian/`: the umbrella chart. See its README for values and required Secrets.
- `quota-service/`: the Quota Service, a separate Go module deliberately outside `go.work`, with its own `Dockerfile` (`ghcr.io/jonmast/quota-service`). See `quota-service/README.md`.
- `meridian/`: the Meridian image (`ghcr.io/jonmast/meridian`): upstream's pinned image plus two patches: `patch-subagent-cache-ttl.mjs`, which gives subagent requests a 5m prompt cache TTL (ADR 0003), and `patch-client-tool-changes.mjs`, which registers tools Pi adds mid-conversation (a fix carried until upstream Meridian has it). When a Meridian bump moves a patched line, the image build fails; update the anchor in the script.
- `blood-meridian/`: Blood Meridian, a reimplementation of the Meridian Upstream in [Blood](https://github.com/anomalyco/blood), with its own `Dockerfile` (`ghcr.io/jonmast/blood-meridian`). The chart can run it beside Meridian, off by default (see the chart README). See `blood-meridian/README.md`.
- `Dockerfile`: Bifrost's transports Dockerfile, linked dynamically so it can load Plugins.
- `client-plugin/`: the OpenCode Client Plugin (TS/Bun). See `client-plugin/README.md` to install and configure it.
- `pi-extension/`: the Pi extension, the Client Plugin for Pi (TS/Bun). See `pi-extension/README.md` to install and configure it.
- `client-shared/`: code both Client Plugins bundle (Gateway and models.dev discovery, Go reasoning variants, the Telemetry Hub client, the Pocket ID login). Never published. The root `package.json` makes the three a Bun workspace with one `bun.lock`.

## Adding a Plugin

Create `plugins/<name>/main.go` (a `main` package; `GetName()` must return `<name>`) and `plugins/internal/<name>/`. Every directory under `plugins/` except `internal/` must be a Plugin. CI builds it, loads it and fails if it isn't `active`. The smoke test loads every Plugin with `config: {}`; a Plugin whose `Init` needs config gets a minimal valid one in `scripts/smoke-test.sh`.

## Checks

`scripts/check.sh` (or `make check`) runs the checks. CI (`.github/workflows/shared-checks.yml`) runs its test steps through the same script.

**What CI runs.** `ci.yml` runs on PRs and on `workflow_dispatch`, not on merges to `main`. A PR runs only the checks its files need: `scripts/ci-changes.sh` maps each path to checks, and changes to a workflow, `scripts/check.sh` or a path with no rule run them all. A docs-only PR (`*.md`, `docs/`) runs nothing. A new push to a PR cancels its running checks. Dispatching CI (as `bump-bifrost.yml` does) and every release run every check. When you add a file a check reads, add its rule to `scripts/ci-changes.sh` and a case to `scripts/ci-changes.test.sh`.

**Caches.** Image builds cache their layers in the GitHub Actions cache, one scope per image (`gateway`, `quota-service`, `blood-meridian`; Meridian has none). A PR or tag run reads its own caches and `main`'s, and nothing else reads what it writes, so `main-cache.yml` writes `main`'s copies when a push to `main` changes their inputs:

- the `gateway` image layers (`Dockerfile`, `.dockerignore`, `bifrost`, `go.work*`, `plugins/`, `scripts/sonic-purego.sh`, `scripts/bifrost-version.sh`), which spares PRs and releases a ~16 minute rebuild of the Bifrost UI and Go modules;
- the `blood-meridian` image layers (the files `blood-meridian/Dockerfile` copies);
- the setup-go module and build caches of the `unit`, `gateway` (e2e) and `quota` jobs (`go.work`, `bifrost`, and the `go.mod`/`go.sum` of `plugins/`, `e2e/` and `quota-service/`);
- the Blood toolchain cache (`blood-meridian/scripts/blood`).

The `quota-service` image layers and the Bun cache are small, so PRs write their own.

Nothing can read a closed PR's or a released tag's caches, so `cache-cleanup.yml` deletes a PR's when it closes and the release's last job deletes its tag's (`scripts/delete-ref-caches.sh`; `DRY_RUN=1` lists instead). `main`'s expire 7 days after their last use.

```sh
git submodule update --init       # once: the Plugins checks and the Gateway image need bifrost/
scripts/check.sh                  # fast parts: bifrost-tags ci-changes plugins client-shared client-plugin pi-extension node quota blood-meridian
scripts/check.sh quota            # one part
scripts/check.sh images e2e       # build the :dev images, smoke test them, check the chart, run e2e
scripts/check.sh all              # every part
scripts/check.sh --help           # what each part runs
```

| Part | Runs | Needs |
| --- | --- | --- |
| `bifrost-tags` | `scripts/latest-bifrost-tag.test.sh` | sh |
| `ci-changes` | `scripts/ci-changes.test.sh`: which checks CI runs for canned lists of changed paths | sh |
| `plugins` | `go test ./...` in `plugins/`, then `scripts/check-drift.sh` | go, the submodule |
| `client-shared`, `client-plugin`, `pi-extension` | `bun install --frozen-lockfile` at the root, then typecheck and `bun test ./src` in the package | bun |
| `node` | the Meridian retention sweep and patch tests (`node --test`) | node |
| `quota` | `GOWORK=off go vet` and `go test` in `quota-service/` | go, Docker |
| `blood-meridian` | `blood check`, `blood test` and `blood build` in `blood-meridian/`, through `blood-meridian/scripts/blood`, which installs the pinned Blood release on first use. CI runs it on Ubuntu 24.04 with apt's `clang-19` and `lld-19` | curl, git, clang and ld.lld (Clang 16+), network on first use |
| `images` | builds `bifrost-meridian:dev`, `ghcr.io/jonmast/meridian:dev`, `ghcr.io/jonmast/blood-meridian:dev` and `ghcr.io/jonmast/quota-service:dev`; `scripts/smoke-test.sh`, `scripts/smoke-test-meridian.sh`, `scripts/smoke-test-blood-meridian.sh`, `scripts/check-chart.sh` | Docker, curl, helm, kubeconform, mikefarah yq v4, the submodule, network (`bifrost-version.sh` asks GitHub for the tag; the Blood Meridian image fetches Blood and the Claude Code CLI) |
| `e2e` | `helm dependency build`, then `go test -tags e2e` in `e2e/` against `$E2E_IMAGE` | go, Docker, helm |

**Tools.** `flake.nix` has a dev shell with every tool but Docker. If a tool is missing from PATH and `nix` is installed, `scripts/check.sh` re-runs itself in that shell, or you can enter it yourself with `nix develop`. Go comes from the toolchain each `go.mod` names (`GOTOOLCHAIN=auto`). The flake also carries Clang and lld 19 for Blood, and sets `BLOOD_CC` to the wrapped `clang`. The flake ships Helm 4, while CI pins Helm 3.18. CI pins Bun 1.3.13, and the flake has a newer 1.x.

**Docker or Podman.** Docker or Podman comes from the host. With rootless Podman and no `DOCKER_HOST` set, the script points `DOCKER_HOST` at `$XDG_RUNTIME_DIR/podman/podman.sock` and sets `TESTCONTAINERS_RYUK_DISABLED=true`. If you run tests without the script, set both yourself.

**Go workspace.** `go.work` includes `bifrost/transports`, so Go commands in the workspace fail until the submodule is checked out. The Quota Service and `e2e/` are outside the workspace: run them with `GOWORK=off`, or with `e2e/`'s own `go.work`, which the script does.

If the drift check fails, pin the Plugins module's dependencies to the versions in `bifrost/transports/go.mod`.

## E2E tests

`e2e/` boots the built Gateway image with the `config.json` that `helm template` renders from the chart defaults. Only site endpoints are overridden (`e2e/testdata/site-values.yaml.tmpl`). Throwaway Postgres and MinIO containers stand in for CNPG and MinIO; in-process stub Upstreams stand in for the real Upstreams. Required Secret references get random values, as if `k8s-conf` had created them. Nothing reaches the network beyond pulling container images, and the harness enforces it:

- Every provider the chart enables by default gets a stub (`e2e.DefaultUpstreams`), wired in `site-values.yaml.tmpl`. Start fails if any rendered provider's `base_url` isn't a stub; a new default provider needs an entry in both places.
- getbifrost.ai's pricing, model parameter and MCP catalog feeds are served by a harness stub.
- The Gateway's `HTTP(S)_PROXY` points at an egress guard that refuses every request, with harness containers and stubs exempt. A test fails if the guard saw any request.

- `E2E_IMAGE` picks the image (default `bifrost-meridian:dev`), `E2E_CHART` the chart directory (default `../charts/bifrost-meridian`, relative to `e2e/`).
- Run it with `scripts/check.sh e2e`, after `scripts/check.sh images` has built the image. Needs Docker or Podman (see Checks for rootless Podman).

To add a test, call `e2e.Start` with the stub Upstreams it needs and any test-only values templates. Templates reach a stub with `{{ upstream "<name>" }}`. Assert on `Upstream(name).Requests()`, and use `CreateVirtualKey` plus `NewRequest`/`Do` for authenticated requests. Dashboard auth is off, so Bifrost's OSS setup lock gates the management API. The chart renders `config.json`'s `setup_token` as `env.BIFROST_SETUP_TOKEN`, and the harness sets that env var to `setupToken` (in `gateway.go`) instead of a random value, so the `pocket-id` Plugin reads the same token. `CreateVirtualKey` and `Log` send it as `X-Bifrost-Setup-Token`.

## Releasing

Push a `vX.Y.Z` tag. `.github/workflows/release.yml` publishes the Gateway, Quota Service, Meridian and Blood Meridian images, the chart, the OpenCode Client Plugin and the Pi extension at exactly that version. See `docs/runbooks/release.md`.

## Bumping Bifrost

`make bump-bifrost [TAG=transports/vX.Y.Z]` (default: newest stable tag) moves the `bifrost/` submodule, the Plugins module's `core`, the chart's `appVersion` and its upstream `bifrost` chart dependency (to the newest published version) in one change. Running it twice changes nothing. Needs go, helm and mikefarah yq v4.

The script doesn't touch the root `Dockerfile`'s base images (node, golang, alpine), and Renovate ignores them. When bumping, re-sync them with upstream's `bifrost/transports/Dockerfile` by hand, keeping the digests pinned.

`.github/workflows/bump-bifrost.yml` runs it weekly, keeps one rolling PR on `bot/bifrost-bump` and dispatches `ci.yml` there. If the chart has moved ahead of the release's config schema, CI fails and the PR is fixed by hand. Merging releases nothing.
