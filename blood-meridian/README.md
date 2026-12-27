# Blood Meridian

A reimplementation of the Meridian Upstream (Claude Code as an Anthropic Messages API) in [Blood](https://github.com/anomalyco/blood) 0.0.25, a pre-alpha language. It is meant to replace `ghcr.io/jonmast/meridian` and to keep one Claude Code process per conversation instead of starting one per request. So far it serves the routes around inference: `/health`, `/v1/models`, auth and Meridian's telemetry. `POST /v1/messages` answers `501`. Not deployed.

## Layout

`package.blood` pins the toolchain (`toolchain: "0.0.25"`) and the `http` package; `package.lock` locks it. Code is under `src/`, one namespace per directory, each with its `*_tests.blood`:

- `server/`: routes, `MERIDIAN_API_KEY` auth, the answer for each route, and the server's limits.
- `telemetry/`: the request and log ring buffers behind `/telemetry/*`, and `cache_miss_alert`.
- `config/`: settings from the environment.
- `api/`: Anthropic error bodies and the model list.
- `adapt/`: client adapters (OpenCode, Pi).
- `cc/`: the Claude Code executable.
- `main.blood`: startup, signals and shutdown.

## Build, test, run

`scripts/blood` runs Blood 0.0.25, installing the release into `${XDG_CACHE_HOME:-~/.cache}/bifrost-meridian/blood` on first use after checking its SHA-256 (`BLOOD_MERIDIAN_TOOLCHAINS` moves it). Blood compiles with Clang 16+ and links with lld; the repo's dev shell (`nix develop`) has both. `scripts/check.sh blood-meridian` from the repo root runs the same steps as below.

```sh
cd blood-meridian
scripts/blood check && scripts/blood test
scripts/blood build -o /tmp/blood-meridian
MERIDIAN_API_KEY=dev /tmp/blood-meridian          # listens on 0.0.0.0:3456
docker build -t blood-meridian:dev .               # linux/amd64
```

The image builds with `BLOOD_CPU=generic`, since some nodes have no AVX2 and Blood targets x86-64-v3 by default. It runs as uid 1000 with `HOME=/home/claude` under `tini`, and carries the Claude Code CLI at `/usr/local/bin/claude`, pinned by `CLAUDE_CODE_VERSION` and `CLAUDE_CODE_SHA256` in the `Dockerfile` (2.1.322, the version the Meridian image runs).

## Config (env)

| Var | Default | |
|---|---|---|
| `MERIDIAN_API_KEY` | empty | Required as `x-api-key` or `Authorization: Bearer` on every route but `/` and `/health`. If `x-api-key` is set it is the one checked. Empty turns auth off, as in Meridian. |
| `MERIDIAN_PROFILES` | empty | JSON array of `{"id", "oauthToken"}` (Claude setup-tokens). Kept in memory only and never logged. Invalid JSON, an empty `id` or `oauthToken`, or a repeated `id` stops startup. |
| `MERIDIAN_HOST_ID` | empty | |
| `MERIDIAN_MAX_CONCURRENT` | `10` | |
| `MERIDIAN_NO_FILE_CHANGES` | empty | Any value turns the "files changed" summary off. |
| `MERIDIAN_PORT` | `3456` | |
| `MERIDIAN_HOST` | `0.0.0.0` | IPv4 only. |
| `MERIDIAN_SHUTDOWN_GRACE_MS` | `30000` | How long open requests get to finish after SIGTERM or SIGINT. |
| `MERIDIAN_IDLE_TIMEOUT_SECONDS` | `120` | How long a connection may take to send a request. |
| `CLAUDE_CODE_DISABLE_1M_CONTEXT` | empty | `1` lists every model with a 200k context. |
| `BLOOD_MERIDIAN_CLAUDE_PATH` | `/usr/local/bin/claude` | The Claude Code CLI. |

`MERIDIAN_PROFILES`, `MERIDIAN_HOST_ID`, `MERIDIAN_MAX_CONCURRENT`, `MERIDIAN_NO_FILE_CHANGES` and `BLOOD_MERIDIAN_CLAUDE_PATH` are read and checked at startup, but nothing acts on them while `/v1/messages` answers `501` (`/health` reports the CLI path).

As in Meridian, each `MERIDIAN_<X>` falls back to `CLAUDE_PROXY_<X>`, except `MERIDIAN_API_KEY` and `MERIDIAN_PROFILES`. A port or host that doesn't parse stops startup; any other number that doesn't parse is replaced by its default, with a warning on stderr. Requests may carry up to 64 MiB of body, 256 header lines and 64 KiB of head.

## Endpoints

- `GET /health` (no auth): `200 {"status":"healthy","version","backend":"claude","mode":"passthrough","claudeExecutable":{"path","source"}}`, `Cache-Control: no-store`.
- `GET /` (no auth): `{"status":"ok","service":"blood-meridian","format":"anthropic","endpoints":[...]}`.
- `GET /v1/models[?limit=&after_id=&before_id=]`: Anthropic's list shape, `{"data":[{"type":"model","id","display_name","created_at","max_input_tokens"}],"has_more","first_id","last_id"}`, over the 15 Claude models Meridian 1.101.0 lists, in its order (`limit` 1 to 1000, default 20). `created_at` is the time of the request, as Meridian's `created` is. `max_input_tokens` is 1M or 200k as Meridian reports it, except `claude-opus-4-6`, which is always 200k here: Meridian gives it 1M only on Max, Team and Enterprise plans.
- `POST /v1/messages`, `POST /messages`: `400 invalid_request_error` unless the body is a JSON object, then `501 api_error`.
- `GET /telemetry/requests?limit=&since=&model=&hops=` and `GET /telemetry/logs?limit=&since=&category=`: JSON arrays, newest first, of Meridian's `RequestMetric` rows (ring of 1000) and `DiagnosticLog` entries (ring of 500), both in memory. `limit` defaults to 50 (requests) or 100 (logs) and is capped at 500; `since` is epoch ms, inclusive, and a read stops at the first entry older than it, as Meridian's does. `hops` is accepted and ignored (one profile, so no route chains). A `limit` or `since` that isn't a whole number counts as absent. Sextant reads both (see `quota-service/README.md`).
- Anything else: `404 {"error":{"type":"not_found","message":"Endpoint not supported: <METHOD> <path>"}}`, after auth for paths under `/v1/`, `/messages` and `/telemetry`.

Errors are Anthropic's `{"type":"error","error":{"type","message"}}`; a missing or wrong key is `401 authentication_error`.

`telemetry.cache_miss_alert(requestId, detail, critical)` writes Meridian's token alert: `[PROXY] <requestId> TOKEN ALERT|TOKEN WARN: <detail>` on stderr, and a log entry in category `token`, level `error` or `warn`, with message `<requestId> cache_miss: <detail>`, the form Sextant keeps.
