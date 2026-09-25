# PROTOTYPE findings: Plugin image build layout (ticket #8)

Pinned at `transports/v2.2.3` (core v1.10.2, Go 1.27.0). Every row was run with `./run.sh` on podman 5.8.6, x86_64.

## Results

| Variant | Host binary | Plugin | Result |
|---|---|---|---|
| `alpine` (musl builder + alpine 3.23 runtime) | dynamic, `-trimpath` | go.work, `-trimpath` | **loads**; all 4 hooks fire; `X-Hello-World-Plugin` header returned. Image 166 MB |
| `debian` (golang trixie + debian trixie-slim) | dynamic, `-trimpath` | go.work, `-trimpath` | **loads**; same. Image 403 MB |
| `alpine STATIC=1` (upstream's `-extldflags '-static'`) | static | go.work | **fails**: `plugin.Open(...): Dynamic loading not supported` |
| `alpine PLUGIN_TRIMPATH=0` | `-trimpath` | no `-trimpath` | **fails**: `plugin was built with a different version of package internal/goarch` |
| `alpine PLUGIN_GOWORK=off` | — | standalone module (upstream example go.mod) | loads; its go.mod happens to match transports exactly |
| `PLUGIN_DRIFT=1 fasthttp@master`, GOWORK off/on | — | fasthttp + x/sys bumped in Plugin | **loads both ways**. Go's check compares package export-data hashes, so API-compatible drift passes silently. With go.work on, the *host* is also bumped |

## Facts learned

1. **Load failures are silent.** In every failing row, `/health` returns `{"status":"ok"}`, nothing is logged at info level, and requests are served without the Plugin. The only signal is `GET /api/plugins` → `status: "error"` plus the error text. The image or deployment needs an explicit check.
2. **The official build is static**, and that's the only reason the upstream image can't load Plugins. Rebuilding the same Dockerfile without `-extldflags '-static'` (keeping `sqlite_static`) is enough. musl `dlopen` works, so **Alpine is viable**, and upstream's runtime, entrypoint and `USER 1000:0` contract stay as they are.
3. **A plain `go.mod` pin + tag can't build the Gateway.** `bifrost-http` does `//go:embed all:ui`, the UI isn't committed (the module zip has no `ui/`), and upstream's Dockerfile builds it with node. So a **source checkout at the tag** is required either way (submodule, or clone in the Dockerfile).
4. **Build flags must match** between host and Plugin (`-trimpath` is proven; toolchain too). One Dockerfile stage building both removes that risk.
5. **A shared `go.work` (transports + our Plugin modules)** puts both in one version graph, so they're consistent by construction. The cost is that a Plugin that raises a shared dependency also raises the Gateway's, away from upstream's tested set. A CI check can flag that: diff `go list -m all` for transports with and without the workspace.
6. WASM Plugins are **deprecated** upstream. `.so` is the only supported path; upstream says webhook Plugins are coming.
7. Disk: the full repo clone includes large docs media. A blobless sparse checkout of `transports/` is enough to build.
