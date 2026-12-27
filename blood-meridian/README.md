# Blood Meridian

A reimplementation of the Meridian Upstream (Claude Code as an Anthropic Messages API) in [Blood](https://github.com/anomalyco/blood) 0.0.25, a pre-alpha language. It is meant to replace `ghcr.io/jonmast/meridian` and to keep one Claude Code process per conversation instead of starting one per request. So far it serves the routes around inference (`/health`, `/v1/models`, auth and Meridian's telemetry), runs the Claude Code process pool that `/v1/messages` will use, and sweeps old transcripts. `POST /v1/messages` answers `501` until the pool is wired to it. Not deployed.

## Layout

`package.blood` pins the toolchain (`toolchain: "0.0.25"`) and the `http` package; `package.lock` locks it. Code is under `src/`, one namespace per directory, each with its `*_tests.blood`:

- `server/`: routes, `MERIDIAN_API_KEY` auth, the answer for each route, and the server's limits.
- `telemetry/`: the request and log ring buffers behind `/telemetry/*`, and `cache_miss_alert`.
- `config/`: settings from the environment.
- `api/`: Anthropic error bodies and the model list.
- `adapt/`: client adapters (OpenCode, Pi).
- `cc/`: the Claude Code process pool (below), and retention.
- `main.blood`: startup, signals and shutdown.

## Claude Code processes (`cc/`)

`BLOOD_MERIDIAN_WARM_PROCESSES` slots each drive at most one `claude` process over stream-json (`codec.blood`). A process serves one conversation for as long as it stays warm, turn after turn:

- **Start** (`spawn.blood`): Meridian's argv without `--max-turns`, plus `--system-prompt-snapshot off` and `--session-id`; the client's tools are an SDK MCP server named `oc` (so the model sees `mcp__oc__<name>`) declared in `initialize`. The environment is an allowlist (`PATH`, `HOME`, locale, proxy and CA variables) plus Meridian's fixed variables, `DISABLE_AUTO_COMPACT=1`, `CLAUDE_CODE_ENTRYPOINT=sdk-ts`, the profile's `CLAUDE_CODE_OAUTH_TOKEN` and `CLAUDE_CONFIG_DIR=<config root>/profiles/<id>`, an optional `ANTHROPIC_DEFAULT_<TIER>_MODEL` pin, and `CLAUDE_CODE_PROMPT_CACHE_TTL=5m` for subagent and compaction sessions (ADR 0003) or `FORCE_PROMPT_CACHING_5M=1`. No `MERIDIAN_*` variable and no API key reaches the child. Effort changes live (`apply_flag_settings`); everything else fixed at spawn is the launch key.
- **Client tools** (`mcp.blood`, `proc.blood`): every `tools/call` is held, keyed by `_meta["claudecode/toolUseId"]`. A reply ends at the `message_stop` of an API message that stopped on `tool_use`; the process keeps its calls parked. The next request's `tool_result`s answer them (a result that comes before its call waits for it), and the same CLI turn goes on.
- **Routing** (`route.blood`, `pool.blood`): a request's messages are normalized (thinking and `cache_control` dropped, keys sorted) and hashed into a prefix chain. It continues a process when it repeats that process's last request, then its reply (text and tool_use ids), then only user-side messages, answering exactly the parked calls. Otherwise it forks from the newest saved point it repeats, in a new process: `--resume <session> --fork-session --resume-session-at <assistant uuid> --session-id <new>`, sending the rest as one user message. With no saved point either, a new process gets the whole history as text, in Meridian's `<conversation_history>` frame. Saved points are kept in memory (at most 4096) and pruned by retention, so after a restart a conversation replays once.
- **Lifecycle**: a turn runs one at a time per process (the same request again gets `SessionBusy`); a full pool stops the least recently used idle process, else parked one, never a running one; an unused process stops after `BLOOD_MERIDIAN_PROCESS_IDLE_SECONDS`; a turn with no output for `MERIDIAN_UPSTREAM_IDLE_MS` fails. A stopping process takes no new turn. Stopping interrupts its turn or parked calls, closes stdin, waits, then kills its process group (grandchildren included). A process that exits fails its turn and any turn queued for it, and its conversation forks from disk on the next request; a fork that dies before answering drops its saved point, so the next try replays. `/health` reports the counts as `processes`.
- **No polling**: each slot's actor sleeps in its own poller until the process writes, a deadline (initialize, stall, idle) passes, or the pool rings the slot's waker with a command; an empty or idle slot uses no CPU. `std.sys.IoChild` keeps its stdout and stderr pipes private, so the child writes them into two FIFOs made with libc `mkfifo` (an `ffi` binding; std has none) under `<config root>/run`, opened before the spawn and unlinked right after it. stdin writes never block: a child that reads none of its input for 30 s counts as crashed.

The internal API is the `blood_meridian.cc.Pool` service: `acquire(TurnRequest { spec, messages })` routes and queues a turn, `poll(turn, mut out)` hands over its events (`Stream`, `Assistant`, `Notice`, then one of `Parked`, `Done { result, raw }`, `Failed { kind, reason }`), `cancel(turn)` interrupts it. None of them blocks. `Wake.wake` rings when events arrive, and `Wake.pool_changed` (with `Pool.generation`) when a slot frees up, so a request refused with `Full` or `SessionBusy` can retry. A turn holds at most 100 000 unread events (past that it fails with `Overflow`), and an ended turn nobody polls is dropped after 5 minutes. Tests run `testdata/fake-claude`, a scripted stand-in for the CLI.

## Retention

At startup and then every `MERIDIAN_RETENTION_INTERVAL_HOURS`, transcripts not modified for `MERIDIAN_RETENTION_DAYS` are deleted under `$HOME/.claude/projects` and `<config root>/profiles/*/projects`, with the directories this empties (never a root); saved fork points last used before the same cutoff are dropped. Files of live sessions, and of sessions whose saved points were used since the cutoff, are kept, symlinks are neither followed nor deleted, and a failure is logged without stopping anything. Each sweep logs `[retention] removed N transcript file(s) and M session-map entr(y/ies) older than Dd` on stderr and as a `lifecycle` telemetry entry. This replaces the chart's Node `retention` sidecar.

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
| `BLOOD_MERIDIAN_WARM_PROCESSES` | `8` | Most Claude Code processes alive at once. |
| `BLOOD_MERIDIAN_PROCESS_IDLE_SECONDS` | `600` | An idle or parked process is stopped after this long unused. |
| `MERIDIAN_UPSTREAM_IDLE_MS` | `90000` | A turn fails after this long without output from its process. |
| `MERIDIAN_CONFIG_DIR` | `$HOME/.config/meridian` | Each profile's `CLAUDE_CONFIG_DIR` is `<this>/profiles/<id>`, as in Meridian. |
| `MERIDIAN_WORKDIR` | empty | The CLI's working directory (it names the transcript directory); empty inherits ours. |
| `MERIDIAN_RETENTION_DAYS` | `30` | Transcripts and saved fork points unused this long are deleted. |
| `MERIDIAN_RETENTION_INTERVAL_HOURS` | `24` | Time between retention sweeps (the first runs at startup). Retention runs when `HOME` or `MERIDIAN_CONFIG_DIR` is set. |

`MERIDIAN_HOST_ID`, `MERIDIAN_MAX_CONCURRENT` and `MERIDIAN_NO_FILE_CHANGES` are read and checked at startup, but nothing acts on them while `/v1/messages` answers `501`.

As in Meridian, each `MERIDIAN_<X>` falls back to `CLAUDE_PROXY_<X>`, except `MERIDIAN_API_KEY` and `MERIDIAN_PROFILES`. A port or host that doesn't parse stops startup; any other number that doesn't parse is replaced by its default, with a warning on stderr. Requests may carry up to 64 MiB of body, 256 header lines and 64 KiB of head.

## Endpoints

- `GET /health` (no auth): `200 {"status":"healthy","version","backend":"claude","mode":"passthrough","claudeExecutable":{"path","source"},"processes":{"warm","busy","parked","idle","slots"}}`, `Cache-Control: no-store`.
- `GET /` (no auth): `{"status":"ok","service":"blood-meridian","format":"anthropic","endpoints":[...]}`.
- `GET /v1/models[?limit=&after_id=&before_id=]`: Anthropic's list shape, `{"data":[{"type":"model","id","display_name","created_at","max_input_tokens"}],"has_more","first_id","last_id"}`, over the 15 Claude models Meridian 1.101.0 lists, in its order (`limit` 1 to 1000, default 20). `created_at` is the time of the request, as Meridian's `created` is. `max_input_tokens` is 1M or 200k as Meridian reports it, except `claude-opus-4-6`, which is always 200k here: Meridian gives it 1M only on Max, Team and Enterprise plans.
- `POST /v1/messages`, `POST /messages`: `400 invalid_request_error` unless the body is a JSON object, then `501 api_error`.
- `GET /telemetry/requests?limit=&since=&model=&hops=` and `GET /telemetry/logs?limit=&since=&category=`: JSON arrays, newest first, of Meridian's `RequestMetric` rows (ring of 1000) and `DiagnosticLog` entries (ring of 500), both in memory. `limit` defaults to 50 (requests) or 100 (logs) and is capped at 500; `since` is epoch ms, inclusive, and a read stops at the first entry older than it, as Meridian's does. `hops` is accepted and ignored (one profile, so no route chains). A `limit` or `since` that isn't a whole number counts as absent. Sextant reads both (see `quota-service/README.md`).
- Anything else: `404 {"error":{"type":"not_found","message":"Endpoint not supported: <METHOD> <path>"}}`, after auth for paths under `/v1/`, `/messages` and `/telemetry`.

Errors are Anthropic's `{"type":"error","error":{"type","message"}}`; a missing or wrong key is `401 authentication_error`.

`telemetry.cache_miss_alert(requestId, detail, critical)` writes Meridian's token alert: `[PROXY] <requestId> TOKEN ALERT|TOKEN WARN: <detail>` on stderr, and a log entry in category `token`, level `error` or `warn`, with message `<requestId> cache_miss: <detail>`, the form Sextant keeps.
