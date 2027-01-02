# Blood Meridian

A reimplementation of the Meridian Upstream (Claude Code as an Anthropic Messages API) in [Blood](https://github.com/anomalyco/blood) 0.0.25, a pre-alpha language. It replaced `ghcr.io/jonmast/meridian` for the clients this stack has (OpenCode, Pi, Hermes), keeping a Claude Code process per conversation (a lane of its session) instead of starting one per request. It serves `/v1/messages` (streaming and JSON), `/v1/models`, `/health` and Meridian's telemetry, and sweeps old transcripts. The umbrella chart deploys it as the stack's only Claude-subscription Upstream (see the chart README's [Blood Meridian](../charts/bifrost-meridian/README.md#blood-meridian) section). Why: [ADR 0010](../docs/adr/0010-blood-meridian-one-claude-code-process-per-session.md).

## Layout

`package.blood` pins the toolchain (`toolchain: "0.0.25"`) and the `http` package; `package.lock` locks it. Code is under `src/`, one namespace per directory, each with its `*_tests.blood`:

- `server/`: routes, `MERIDIAN_API_KEY` auth, the answer for each route, the server's limits, and `/v1/messages` (`messages.blood`: the worker that runs a request, the streaming flights, the busy wait).
- `adapt/`: client adapters, session keys, request kinds and the launch spec (model, thinking, effort, tools, system prompt); `scrub.blood` holds the three scrubs.
- `api/`: request parsing, translating the CLI's events into the client's stream or JSON message, error mapping, the model list.
- `cc/`: the Claude Code process pool (below), and retention.
- `telemetry/`: the request and log ring buffers behind `/telemetry/*`, and the token-health alerts.
- `config/`: settings from the environment.
- `main.blood`: startup, signals and shutdown.

## Requests

A `/v1/messages` request runs on a worker of the server's worker lane (`BodyPlan.Worker`), so parsing a large body never blocks the reactor. The worker parses, validates and plans the request (every `400` comes before any header). Then:

- **A streaming request** gets its `200` and SSE head at once, as Meridian answered. The reactor waits for its session, a process and a `MERIDIAN_MAX_CONCURRENT` permit, sending `: ping` (one at once if it has to wait, then every 15 s), and then streams the turn.
- **A non-streaming request** waits on the worker, polls the turn itself, and answers one JSON message.

### Adapters and session keys

| Adapter | Detected by (first rule that matches) | Session key |
|---|---|---|
| `pi` | `x-meridian-agent: pi`, or a User-Agent `pi/…` or `pi (…)` | `x-session-affinity`, else `metadata.user_id.session_id` (an object or a JSON string of one) |
| `opencode` | `x-meridian-agent: opencode`, `x-opencode-session`, or a User-Agent `opencode/…` | `x-opencode-session`, else `x-session-affinity`; with `x-opencode-agent-mode: subagent`, `<session>#<x-opencode-agent-name>` |
| `generic` (Hermes, Claude Code, any other client) | anything else | The first of `x-session-id`, `x-session-affinity`, `x-claude-code-session-id`, `metadata.user_id.session_id` |

- **A session id is required.** A request with none gets `400 invalid_request_error` ("A session id is required: send x-session-id, x-session-affinity, …") before it reaches the pool. Hermes sends one with `session_affinity_header: x-session-id` on its provider entry.
- **A session is a group of conversations.** Clients send their id as an affinity hint: Hermes's delegates and title and vision calls, and Claude Code's subagents, share their conversation's id. Each conversation within a session runs on a lane of its own (see Routing). Sources (`.slim/deepwork/research-session-norms.md`): Hermes's `session_affinity_header`, Claude Code's `x-claude-code-session-id` and `metadata.user_id` (a JSON string with `session_id`), OpenCode's `x-opencode-session` and `x-session-affinity`, Pi's `x-session-affinity`.
- **`x-session-affinity` alone** no longer means OpenCode (Meridian's rule): Hermes may send it.
- **Detached one-shots.** A request with no session id whose `x-meridian-source` starts with `subagent-` (OpenCode's title and summary calls, a Pi child without a session) runs on a process of its own, which keeps no saved point, is never routed to again and stops after the turn.
- **Child keys.** A request with a session id whose source starts with `fork-` or `subagent-` gets its own key `<session>#<source>` and names `<session>` as its parent. It may fork from its parent's saved points, but it never takes or evicts the parent's process.
- **Key rules.** A key is 1 to 256 printable ASCII bytes without spaces. Spaces and non-ASCII bytes in an agent name or source become `_`, and control characters are refused. Keys are scoped per profile.

### Kinds, models, thinking and effort

| Kind | When | Model tier | Prompt cache TTL |
|---|---|---|---|
| Primary | otherwise | 1M where the alias allows it | the CLI's default (1h on a subscription) |
| Subagent | `x-opencode-agent-mode: subagent`, or a `subagent-*` source | 200k | `CLAUDE_CODE_PROMPT_CACHE_TTL=5m` (ADR 0003) |
| Compaction | `x-meridian-source: fork-compaction` | 1M | `CLAUDE_CODE_PROMPT_CACHE_TTL=5m` |

- **Model map** (Meridian's `mapModelToClaudeModel`):
  - A name containing `haiku` maps to `haiku`, `fable` or `mythos` to `fable[1m]`, and `opus` to `opus[1m]`; anything else (including an unknown model) maps to `sonnet[1m]`.
  - The `[1m]` is dropped for subagents, for ids containing `4-5`/`4.5`, when `MERIDIAN_1M_CONTEXT_SUPPORT` is `0`/`false`/`no`, or when `MERIDIAN_OPUS_MODEL=opus`, `MERIDIAN_FABLE_MODEL=fable` or `MERIDIAN_SONNET_MODEL=sonnet`. Unlike Meridian, sonnet gets `[1m]` by default: current Sonnet models have a 1M window at standard pricing.
  - An id `claude-<sonnet|opus|haiku|fable|mythos>-<digit>…` (case and a `[1m]` suffix ignored) is pinned: `ANTHROPIC_DEFAULT_<TIER>_MODEL=<id>` and `CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK=1` (mythos uses the FABLE tier). Unpinned tiers run the model the CLI's own catalog resolves the tier alias to (below), set as `ANTHROPIC_DEFAULT_<TIER>_MODEL`; until the probe succeeds, or for a tier it didn't list, they run `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5` and `claude-fable-5-1`.
  - The context window (which sizes the replay budget) is 1M for a `[1m]` alias, else the window the catalog reports for the resolved model (measured by the CLI probe or the Models API's `max_input_tokens`), else Meridian's rule (1M for Haiku 5.5, 200k otherwise); `CLAUDE_CODE_DISABLE_1M_CONTEXT=1` makes it 200k.
- **Model catalog.** A task fills the catalog at startup, from Anthropic's Models API when `MERIDIAN_MODELS_API_KEY` is set or else by asking the Claude Code CLI.
  - **Anthropic Models API** (`MERIDIAN_MODELS_API_KEY` set, which the chart fills from `bifrost-secrets` key `anthropic_api_key`, the same key as Bifrost's `anthropic-api` provider): `GET https://api.anthropic.com/v1/models?limit=100` with `x-api-key` and `anthropic-version: 2023-06-01`, following `after_id=<last_id>` while `has_more` (stopping on a repeated `last_id`). The catalog has one entry per distinct id in response order, its `display_name`, its `max_input_tokens` when positive as the context window (else none, so `/v1/models` lists 200k), and each tier alias (`opus`, `sonnet`, `haiku`, `fable`) as the first model whose `line` names it. On success it logs one `[PROXY] models: …` line on stderr and a `lifecycle` info entry in `/telemetry/logs` without the key, serves the catalog, and probes again after 1 hour so new models appear without a restart. Any network, HTTP or decode failure logs `[PROXY] models: …` and a `lifecycle` warning (never the key or a response body), keeps the last probed catalog or the built-in list, and retries after 1 min, doubling up to 30 min. The key is used only in the request header: it is never logged and never reaches a Claude Code child.
  - **Claude Code probe** (`MERIDIAN_MODELS_API_KEY` unset): as the first profile (every request runs on it, and profiles share the binary), it starts the CLI with `-p --input-format stream-json --output-format stream-json --verbose --tools "" --strict-mcp-config --setting-sources= --no-session-persistence`, a slot's environment minus `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, `DISABLE_TELEMETRY` (with either the CLI lists only its five alias rows) and the tier pins, and sends `initialize`, then `set_model` and `get_context_usage` (`rawMaxTokens`) for each listed model. No user message is sent, so no model is called.
    - The catalog: one entry per resolved id in the CLI's order (the `default` row skipped), named by the model's own row, with its measured window; and each alias's model. A model `set_model` refuses keeps no window. If the CLI lists only its tier aliases (its remote model list is off for a setup token), the built-in list stays.
    - Each answer must come within 15 s and the whole probe within 60 s; the process is then always killed and reaped. A failure is logged (`[PROXY] models: …` on stderr and a `lifecycle` warning in `/telemetry/logs`), the built-in list stays, and the probe retries after 1 min, doubling up to 30 min. After a success it doesn't probe again: the CLI version is fixed in the image.
  - Processes started before a probe succeeded keep the built-in tier pins; their launch key differs, so later requests fork onto new processes once.
- **Thinking.**
  - `x-opencode-thinking` (JSON) wins over the body's `thinking`.
  - `adaptive` or `enabled` (any `budget_tokens`) becomes `--thinking adaptive`, and `disabled` becomes `--thinking disabled`. No thinking at all leaves the CLI's default.
  - A `display` of `summarized`, `omitted` or `highlights` goes to `--thinking-display`; any other value is dropped.
  - `claude-opus-5-6` and `claude-sonnet-5-6` take adaptive thinking only, and `claude-haiku-5-5` refuses `disabled` and `display: omitted`. Both rules answer `400` with Meridian's messages.
- **Effort.** `x-opencode-effort`, else the body's `effort`, `reasoning_effort` or `output_config.effort` (the first one present). If that value is invalid, the newest `system` message's `output_config.effort` is used instead (Pi puts effort there). Valid values are `low`, `medium`, `high`, `xhigh` and `max`.
- **What fixes a process.** Model, pin, thinking, tools, system prompt, TTL kind and working directory are fixed when a process starts: together they are its launch key. A request with another launch key forks its session onto a new process. Effort is not part of the key: it changes on the live process (`apply_flag_settings {effortLevel}`).

### Tools and the system prompt

- **Client tools.**
  - The client's tools become an SDK MCP server named `oc`, so the model sees `mcp__oc__<name>`. Schemas pass verbatim, and a name given twice keeps its last definition.
  - OpenCode and generic clients with more than `MERIDIAN_DEFER_TOOL_THRESHOLD` (15) tools, and none marked `defer_loading`, defer all but `read`, `write`, `edit`, `bash`, `glob` and `grep` behind ToolSearch.
  - A client that marks tools `defer_loading` defers exactly those.
  - Anthropic server tools (`web_search_*`, `web_fetch_*`) are refused with Meridian's `400`.
- **Tool input repair** (Meridian's `normalizeToolInput`). A client tool call whose schema declares a number, integer, boolean, object or array field, or any call to `task`, has its streamed input held until the block ends and sent in one delta, repaired:
  - a string where the schema declares a number, integer, boolean, object or array is converted when unambiguous, nested fields included;
  - with a required field missing, `snake_case` and `camelCase` keys are renamed to the schema's;
  - `task`'s `subagent_type` resolves to an agent name (`Explore` → `explore`, `general-purpose` → `general`).
  - a numeric string becomes a number in JavaScript's form (`"1.50"` → `1.5`, `"-0"` → `0`, `"1e21"` → `1e+21`), but keeps the client's digits when it has more than 15 significant digits or is subnormal. An integer field takes only whole values up to 9007199254740991 (`Number.MAX_SAFE_INTEGER`), and a value that isn't finite (`"1e400"`) stays a string.

  The CLI keeps the model's own input. The pool's digest reads tool_use ids, not inputs, so the next request still continues.
- **Task agents.** For OpenCode and generic clients, the agents a `task` tool describes (else its `subagent_type` enum), with Meridian's defaults (`build`, `plan`, `explore`, `general`), Title-Case variants and `general-purpose`, are named in Meridian's note at the end of the client prompt ("IMPORTANT: When using the task/Task tool, the subagent_type parameter must be one of these exact values …").
- **Structured output.** `output_config.format` (`json_schema` with an object schema, validated with Meridian's messages; never with tools) becomes `--json-schema`, a root `$schema` dropped. The turn's events stay hidden, and the reply is the CLI's `structured_output` as one text block (streamed as a synthetic message, or as JSON). Without a `structured_output` the request fails with `500`. Such a reply's digest doesn't match the client's echo, so the next turn forks or replays.
- **Advisor.** An `advisor_*` tool is removed from the tools and its `model` becomes the CLI's `advisorModel` setting (in `--settings`).
- **Pi tool changes.**
  - `tool_addition` and `tool_removal` blocks in `system` messages apply in transcript order, as the Meridian patch we carried before 1.101.0 did (upstream 1.101.0 handles only by-value additions, and keeps `defer_loading`).
  - A by-value definition adds or redefines a tool, and a `tool_reference` activates a declared one; both drop `defer_loading`. A removal drops a tool by name.
  - The model sees these blocks as `[Client added tool: <name>]` and `[Client removed tool: <name>]`.
- **System prompt.**
  - The client's prompt (its text blocks joined with `\n`, without `x-anthropic-…header:` blocks) is scrubbed, then appended to the `claude_code` preset with Meridian's notes: the working-directory note, git status, replay provenance, the scratchpad note (unless `MERIDIAN_SUPPRESS_SCRATCHPAD=0`) and the list of deferred tools.
  - OpenCode's `subagent-title` and `subagent-summary` calls get the prompt without the preset, as in Meridian.
- **Scrubs.** These are the three plugins the chart installed, built in. They change the system prompt only, never messages.

  | Scrub | Runs on | Does |
  |---|---|---|
  | opencode-scrub 0.3.0 | OpenCode and generic clients | Replaces OpenCode's and OhMyOpenCode's identity lines and brand words, and drops the feedback and docs paragraphs, `<agent-identity>`, `<omo-env>` and the model line. Cuts env blocks down to `<env>\n  Working directory: X\n</env>`. Minimal mode (`MERIDIAN_OPENCODE_SCRUB_MODE=minimal`) keeps the brand words. |
  | pi-scrub 0.2.3 | every request | Replaces Pi's identity line, and drops the Pi docs section and a duplicate env block. |
  | hermes-scrub 0.2.0 | every request | Writes Hermes's tool identifiers (`session_search`, `skill_manage`, …) with spaces. |

  Their tests compare against the plugins' own code on the same inputs.

### Headers

| Honoured | |
|---|---|
| `x-api-key`, `Authorization: Bearer` | Auth (`x-api-key` wins). |
| `x-request-id` | The telemetry row's `requestId` (at most 200 bytes); Sextant joins on it. Without it, a UUID. |
| `x-meridian-agent`, `user-agent` | Adapter detection. |
| `x-opencode-session`, `x-session-id`, `x-session-affinity`, `x-claude-code-session-id` | Session key. |
| `x-opencode-agent-mode`, `x-opencode-agent-name` | Subagent kind and key. |
| `x-meridian-source` | Kind, child key, detached one-shots; telemetry `requestSource` (cut to 64 bytes). |
| `x-opencode-thinking`, `x-opencode-effort` | Thinking and effort. |
| `x-meridian-cache-ttl` | Validated as Meridian does (anything but `5m` is a `400`); `5m` changes nothing. |

Ignored: `anthropic-beta`, `anthropic-version`, `x-meridian-profile` (the first profile always serves), `x-claude-code-agent-id`, `x-parent-session-id`, `x-opencode-parent-session-id`, `x-meridian-opencode-turn`, `x-opencode-task-budget`, `x-bifrost-*` and `x-opencode-request`/`client`/`project`. In the body, `max_tokens`, `temperature`, `stop_sequences` and the like are ignored, as in Meridian.

### Responses

- **Streaming.**
  - `text/event-stream` (chunked, `Connection: close`) carrying the CLI's own Anthropic events.
  - **Model echo:** the first `message_start` carries the requested model, verbatim.
  - **Usage:** the API's usage as it comes, including `cache_creation.ephemeral_5m_input_tokens` and `ephemeral_1h_input_tokens`.
  - **Hidden internal tools:** ToolSearch and any non-`oc` tool calls are removed with their deltas, block indexes stay contiguous, and client tool names lose the `mcp__oc__` prefix. Thinking blocks pass through with their signatures.
  - **Ending:** the last `message_delta` is held to the end and sent as the API sent it, or as a synthetic one when the stop reason differs. A reply that stopped for client tools ends with `stop_reason: tool_use`. There is one `message_stop`.
  - **Pings:** a `: ping` comment goes out after 15 s without output.
- **JSON.**
  - `{id, type: "message", role, content, model (as requested), stop_reason, usage}`, with `X-Claude-Session-ID` naming the CLI session.
  - Content is rebuilt from the stream (text, thinking with its signature, tool_use with parsed input).
  - A reply with no content gets Meridian's fallback text.
- **Errors.** Errors are Anthropic's `{"type":"error","error":{"type","message"[,"retry_after"]}}`.
  - Before headers (every JSON reply, and a stream refused before it starts), the status is the error's own.
  - Once a stream has begun (HTTP 200), a failure is an `event: error` frame: the whole body when no `message_start` went out, otherwise after the open blocks close and a `message_delta` with `stop_reason: max_tokens`, before `message_stop`.
  - `retry_after` (seconds) comes with 429, 503 and 529 only. It is taken from a `retry-after` in the CLI's text, else from the rate-limit reset the CLI reported, else 60 for 429 and 5 otherwise, and is capped at 24 h. JSON replies also send the `Retry-After` header.

  | Status | Type | When |
  |---|---|---|
  | 400 | `invalid_request_error` | Unparseable or non-object body, missing or empty `messages`, missing or bad session id, server tools, a bad `x-meridian-cache-ttl`, thinking a model can't honor, parked calls left unanswered (`tool_result missing for parked call(s): …`), an over-long prompt. |
  | 401 | `authentication_error` | A missing or wrong API key, or the CLI not logged in or its login rejected (also a bare exit 1, as Meridian maps it). |
  | 402 | `billing_error` | Subscription or billing refusals. |
  | 413 | (server) | A body over 64 MiB. |
  | 429 | `rate_limit_error` | Usage and rate limits ("hit your … limit", HTTP 429, out of credits). |
  | 499 | `request_cancelled` | The client left; its turn is interrupted (telemetry only: nothing reaches the client). |
  | 500 | `api_error` | The CLI couldn't start, no profile is configured, or an unclassified CLI error (its text). |
  | 502 | `api_error` | The CLI exited unexpectedly, the API had a server error, or a fork was refused over tool_use/tool_result pairing (its saved point is dropped, so a retry replays). |
  | 503 | `overloaded_error` / `api_error` | No process or permit within the queue wait (`retry_after: 5`; for a stream, an error frame after its `200`, and the row still says 503), shutting down (`x-meridian-draining: 1`), the API overloaded, or the CLI stopped by a signal (exit 143/137). The worker lane also sheds requests past 1024 in flight with a plain `503` and `Retry-After: 5`. |
  | 504 | `upstream_timeout` / `timeout_error` | No output for `MERIDIAN_UPSTREAM_IDLE_MS`, or the CLI reported a timeout. |

## Claude Code processes (`cc/`)

`BLOOD_MERIDIAN_WARM_PROCESSES` slots each drive at most one `claude` process over stream-json (`codec.blood`). A process serves one conversation of one session (a lane) for as long as it stays warm, turn after turn. A session holds up to `BLOOD_MERIDIAN_LANES_PER_SESSION` lanes, each with its own launch key, history and saved points.

- **Start** (`spawn.blood`):
  - Meridian's argv without `--max-turns`, plus `--system-prompt-snapshot off` and `--session-id`. The client's tools are the SDK MCP server `oc`, declared in `initialize`.
  - The environment is an allowlist (`PATH`, `HOME`, locale, proxy and CA variables) plus Meridian's fixed variables, `DISABLE_AUTO_COMPACT=1`, `CLAUDE_CODE_ENTRYPOINT=sdk-ts`, the profile's `CLAUDE_CODE_OAUTH_TOKEN` and `CLAUDE_CONFIG_DIR=<config root>/profiles/<id>`, the model pin, and the 5m TTL for subagent and compaction sessions. No `MERIDIAN_*` variable and no API key reaches the child.
- **Routing** (`pool.blood`, `route.blood`). Each request names a session; it is matched only against that session's lanes and saved points (and its parent's), in this order:
  - **Continue:** a lane takes the turn when the launch key matches and the request repeats that lane's last request, then its reply (text and tool_use ids), then adds only user-side messages. Messages are normalized (thinking and `cache_control` dropped, keys sorted) and hashed.
  - **Wait:** a request that repeats a running lane's request (same launch key) waits for that lane.
  - **Replace:** a request that extends a lane under another launch key (new tools, model or prompt) forks onto that lane's slot, which stops first.
  - **Fork:** otherwise it forks from the newest saved point of any of the session's lanes (or its parent's) that it repeats, on a new lane: `--resume <cli session> --fork-session --resume-session-at <assistant uuid> --session-id <new>`, sending the rest as one user message.
  - **Replay:** with no saved point, the history goes in as text in Meridian's `<conversation_history>` frame, on a new lane.
  - **The lane cap** is soft: a new lane past `BLOOD_MERIDIAN_LANES_PER_SESSION` still takes an empty slot. Only on a full pool does it take the session's least recently used idle lane (keeping its number), or wait with none idle. So lanes parked on each other's side calls can't deadlock while there is room. A parked or running lane is never taken by a request that doesn't extend it, so a Hermes parent parked on `delegate_task` keeps its process while its delegates run beside it. A conversation whose history was rewritten (compaction) gets a new lane, and the old one idles out.
  - A fork waits while the process that wrote its transcript is still stopping.
- **Replay budget:** Meridian's `trimReplayHistory`. The budget is `floor(0.9·w) − min(64k, w/10)` tokens: 160 000 for a 200k window, 836 000 for 1M (`[1m]` aliases and Haiku 5.5). `MERIDIAN_REPLAY_BUDGET_TOKENS` replaces it. The live tail, the first message (if it costs at most a tenth of the budget) and whole earlier turns that fit are kept, with a `[Meridian: N earlier messages (~T tokens) were omitted …]` note. A new session sent several user messages is trimmed the same way.
- **Parked tool calls** (`mcp.blood`, `proc.blood`):
  - Every `tools/call` is held, keyed by `_meta["claudecode/toolUseId"]`. A reply ends at the `message_stop` of an API message that stopped on `tool_use`, and the process keeps its calls parked.
  - The next request's `tool_result`s answer them (a result that comes before its call waits for it), and the same CLI turn goes on.
  - A request that answers only some of them, or sends text instead, gets a `400`.
- **Busy sessions and a full pool:**
  - A request whose lane is mid-turn, or whose session is at its lane cap on a full pool with no idle lane, answers `SessionBusy`. A request also needs a free slot and one of `MERIDIAN_MAX_CONCURRENT` permits.
  - Waiters are served first come, first served: each takes a ticket on arrival.
  - **Within a session**, a waiter goes after older ones that haven't tried yet or wait for a permit, and after those blocked on the same thing (a lane, the lane cap, or a free slot). Meanwhile a newer request may continue another lane, but starts no process ahead of one blocked on the cap or on a slot.
  - **Permits** go to the oldest waiter that can use one. A waiter blocked on a lane or the cap, or only queued behind a slot waiter, gives its permit back in the same step as it blocks; one that found no free slot itself keeps it.
  - A non-streaming request's worker retries every 20 ms. A stream retries on the reactor only when the pool or the queue changed, or its deadline passed; while any stream waits, the reactor is woken every 150 ms, so its deadline is kept. Either way the history is normalized once, up front, and a request that must wait builds no replay text.
  - At most `BLOOD_MERIDIAN_MAX_QUEUED` requests wait at once; one more gets `503 overloaded_error` with `retry-after: 5` before any header.
  - Past `BLOOD_MERIDIAN_QUEUE_WAIT_MS`, a non-streaming request gets a `503`, and a stream an `overloaded_error` frame.
  - A full pool stops an idle one-shot's process first, then the least recently used idle lane of a session over its lane cap, then of a session with several lanes, then any idle one, else a parked one (first of a session over its lane cap); never a running one, a waiting child's parent, or a parked lane of the requesting session.
- **Lifecycle.**
  - **Warm during a tool loop, not between turns:** memory, not CPU, is the scarce resource. A parked process (its reply stopped on client tool calls) stops after `BLOOD_MERIDIAN_PARKED_IDLE_SECONDS` (300) without their results; an idle one (its turn ended) after `BLOOD_MERIDIAN_PROCESS_IDLE_SECONDS` (30). A stopped process's session keeps its saved points: its next turn forks, and tool results that come after a parked process stopped fork from the point where it parked.
  - **Recycling by size:** after a turn ends idle (never while running or parked), the CLI's resident memory (`VmRSS` in `/proc/<pid>/status`) is read, and a process past `BLOOD_MERIDIAN_PROCESS_MAX_RSS_MB` is stopped; its next turn forks. A long-lived CLI's memory is reported to grow without bound. Only the CLI's own pid is read, not its process group: its tools are the client's, served over our MCP server, so it runs no tool processes, and summing the group would mean listing all of `/proc` after each turn. Without a readable `/proc` (a non-Linux dev box) nothing is recycled. Each recycle logs `[lifecycle] recycled claude pid=… rss=…MB limit=…MB key=<session>/<lane>` on stderr and as a `lifecycle` telemetry entry.
  - A turn with no output for `MERIDIAN_UPSTREAM_IDLE_MS` fails.
  - Stopping interrupts the process's turn or parked calls, closes stdin, waits, then kills its process group (grandchildren included).
  - A process that exits fails its turn, and its session forks from disk next time. A fork that dies before answering drops its saved point, so the next try replays.
  - **A refused fork:** if a fork's first turn ends in an API error about tool_use/tool_result pairing (e.g. `unexpected tool_use_id`, `tool_use ids were found without tool_result blocks`), as it might when forking from a parked point, the saved point and the later ones are dropped and the request fails with `502 api_error` ("could not resume this conversation from its saved point … retry the request and the history is replayed"). The retry replays.
  - A client that leaves (streaming or not) interrupts its turn.
  - **One-off children:** a child session's turn with nothing to resume (no saved point of its own and none of its parent's used, e.g. OpenCode's `generate` or `summary` with a session id) stops its process once the turn ends idle. The process keeps its saved point, so a later turn of that child forks. A child that parks on tool calls keeps its process until it ends idle.
  - `/health` reports the counts as `processes`.
- **Saved points:** kept in memory, at most 64 per lane of the cap (64 × `BLOOD_MERIDIAN_LANES_PER_SESSION`) per session and 4096 in all. Retention prunes them per session, so after a restart a session replays once.
- **No polling:**
  - Each slot's actor sleeps in its own poller until the process writes, a deadline passes, or the pool rings the slot's waker; an empty or idle slot uses no CPU.
  - `std.sys.IoChild` keeps its stdout and stderr pipes private, so the child writes them into two FIFOs made with libc `mkfifo` (an `ffi` binding) under `<config root>/run`, opened before the spawn and unlinked right after it.
  - stdin writes never block: a child that reads none of its input for 30 s counts as crashed.

The pool's interface is the `blood_meridian.cc.Pool` service: `acquire`, `poll` (events `Stream`, `Assistant`, `Notice`, then `Parked`, `Done` or `Failed`), `cancel`. None of them blocks. `Wake.wake` rings the HTTP reactor when events arrive, and `Wake.pool_changed` when a slot frees up. Tests run `testdata/fake-claude`, a scripted stand-in for the CLI, through the real server.

## Telemetry

One row per `/v1/messages` request in `/telemetry/requests`, in Meridian's `RequestMetric` shape:

- `requestId`, `timestamp` (completion), `adapter`, `requestSource`, `model` (the CLI alias) and `requestModel`, `profileId`, `routeKind` (`active`), `mode`.
- `isResume`, `isPassthrough` (always `true`), `lineageType`, `sdkSessionId` (the CLI session), `toolCount`, `hasDeferredTools`, `messageCount`.
- `status`, `error` (the error type, or `null`).
- `queueWaitMs` (also `sessionQueueWaitMs`), `ttfbMs`, `upstreamDurationMs`, `totalDurationMs`, `contentBlocks`, `textEvents`.
- On success, the token counts and `cacheHitRate`.

A stream that failed after its 200 is recorded with the error's status, so Sextant's `status >= 400` counts it as failed.

| Route | isResume | lineageType |
|---|---|---|
| Continued (the session's live process) | `true` | `continuation` |
| Forked (resumed from a saved point) | `true` | `continuation` |
| Fresh (nothing to carry over, or a one-shot) | `false` | `new` |
| Replayed (history as text) | `false` | `diverged` |

- **Token-health alerts.** After each successful turn, Meridian's `detectTokenAnomalies` compares the row with the previous successful row of the same CLI session (`context_spike`, `cache_miss`, `output_explosion`).
  - `cache_miss` fires on a resumed turn with a cache hit rate of at most 5%: `warn` with no previous row, `error` with one.
  - Each anomaly goes to stderr as `[PROXY] <requestId> TOKEN ALERT|TOKEN WARN: <detail>`, and to `/telemetry/logs` in category `token` as `<requestId> <type>: <detail>`, the form Sextant keeps.
- **What changes for Sextant.**
  - `sdkSessionId` is the session's CLI session, and it stays the same across continued turns: Meridian forked a new one every turn. More turns now have a previous row, so `cache_miss` alerts that were mostly `warn` become `error`, and `context_spike` and `output_explosion`, which need a previous row, can now fire.
  - `adapter` is `generic` for Hermes and other unrecognised clients, where Meridian said `opencode`.
- **Log lines.** Each routed request also logs Meridian's request line (`[PROXY] <id> adapter=… model=… stream=… tools=… lineage=… session=… route=… key=<session>/<lane> …`) on stderr and as a `session` log entry, plus `[PROXY] <id> usage: …` on success. A failed turn logs `[PROXY] <id> error <status> <type>: <message>` followed by what it was classified from (the CLI's text, its synthetic messages and its raw result, clipped to 8 KiB), on stderr and as an `error` log entry; the client gets only the message. A too-long prompt's message ends with Claude Code's own line, e.g. `(Claude Code: Prompt is too long: 250000 tokens > 200000 maximum)`.

## Retention

- **When:** at startup, then every `MERIDIAN_RETENTION_INTERVAL_HOURS`.
- **What goes:** transcripts not modified for `MERIDIAN_RETENTION_DAYS`, under `$HOME/.claude/projects` and `<config root>/profiles/*/projects`, with the directories this empties (never a root). The saved points of sessions unused since the same cutoff are dropped.
- **What stays:** files of live sessions, and of sessions with recently used saved points. Symlinks are neither followed nor deleted. A failure is logged without stopping anything.
- **Logging:** each sweep logs `[retention] removed N transcript file(s) and M session-map entr(y/ies) older than Dd` on stderr and as a `lifecycle` telemetry entry.

This replaced the Node `retention` sidecar the chart ran beside Meridian.

## Deliberate differences from Meridian

| Area | Difference |
|---|---|
| Process model | One process per conversation (a lane of its session), reused across turns; tool calls park instead of Meridian's deny-and-resume, so a tool round trip doesn't fork a new transcript. A process stays warm through a tool loop (300 s parked) but stops 30 s after its turn ends, or at once when it has grown past 1 GiB; the next turn then forks, as every Meridian turn did. |
| Plugins | No plugin API and no `MERIDIAN_PLUGINS`; the three scrubs are built in. |
| Session id | Required (`400` without one), except for detached `subagent-*` one-shots. Meridian fell back to a history fingerprint, so Hermes needs `session_affinity_header: x-session-id`; nothing else about Hermes is special. |
| Routing | By session key and, within it, by lane, not by Meridian's durable lineage store. A parked process accepts only all of its results (`400` otherwise) where Meridian replayed. Children (`#<source>`) never share their parent's process. |
| Adapter detection | `x-session-affinity` alone gives `generic`, not `opencode`. |
| Cache TTL | 5m only for subagent and compaction requests. `x-meridian-cache-ttl: 5m` and Oh My Pi side calls, which Meridian 1.101 pins to 5m, keep the default. |
| JSON usage | The non-streaming body keeps `cache_creation` (the 5m/1h split); Bifrost and Sextant read it. |
| `generic` adapter | Clients Meridian served as `opencode` by default report `generic`; opencode-scrub and the Task-agent note still apply to them. |
| `sdkSessionId` | Stable across a session's continued turns (Meridian's changed every turn), which shifts Sextant's token alerts (see Telemetry). |
| Queued streams | A stream gets its `200` before it waits, as in Meridian, but a stream that has to wait gets its first `: ping` at once rather than after 15 s. Waiting requests are capped (`BLOOD_MERIDIAN_MAX_QUEUED`). |
| Tool input numbers | A repaired number is written in JavaScript's form except with more than 15 significant digits or when subnormal, where the client's digits are kept (Meridian's `Number()` would round them). |
| Child environment | An allowlist: no `MERIDIAN_*` variable, `MERIDIAN_PROFILES` or API key reaches the CLI. |
| Retention | Built in (no Node sidecar). |
| Fork points | In memory: after a restart each session replays once. |
| Telemetry | Request lines add `route=` and `key=<session>/<lane>`. `proxyOverheadMs` is 0 and `sdkQueueWaitMs` is 0 (waits are in `queueWaitMs`). |
| Not implemented | Task budgets, `MERIDIAN_ENFORCE_MAX_TOKENS`, the "Files changed" summary (off in this deployment), profile pinning and multi-profile routing, `MERIDIAN_DEFAULT_*_MODEL`, the internal retries (rate-limit backoff, `[1m]` fallback, resume refusals), silent-turn recovery, the repeated-stall ceiling, registering Task agents with the CLI (they only feed the note and alias resolution; the CLI's Agent tool is disabled anyway), CORS, and the routes `/metrics`, `/livez`, `/readyz`, `/inflight`, `/drain`, `/v1/sessions/*`, `/v1/usage/*` and `/v1/messages/count_tokens` (404). |

## Build, test, run

`scripts/blood` runs Blood 0.0.25, installing the release into `${XDG_CACHE_HOME:-~/.cache}/bifrost-meridian/blood` on first use after checking its SHA-256 (`BLOOD_MERIDIAN_TOOLCHAINS` moves it). Blood compiles with Clang 16+ and links with lld; the repo's dev shell (`nix develop`) has both. `scripts/check.sh blood-meridian` from the repo root runs the same steps as below.

```sh
cd blood-meridian
scripts/blood check && scripts/blood test
scripts/blood build -o /tmp/blood-meridian
MERIDIAN_API_KEY=dev /tmp/blood-meridian          # listens on 0.0.0.0:3456
docker build -t blood-meridian:dev .               # linux/amd64
```

The image builds with `BLOOD_CPU=generic`, since some nodes have no AVX2 and Blood targets x86-64-v3 by default. It runs as uid 1000 with `HOME=/home/claude` under `tini`, and carries the Claude Code CLI at `/usr/local/bin/claude`, pinned by `CLAUDE_CODE_VERSION` and `CLAUDE_CODE_SHA256` in the `Dockerfile` (2.1.322, the version the Meridian image last ran).

## Config (env)

| Var | Default | |
|---|---|---|
| `MERIDIAN_API_KEY` | empty | Required as `x-api-key` or `Authorization: Bearer` on every route but `/` and `/health`. If `x-api-key` is set it is the one checked. Empty turns auth off, as in Meridian. |
| `MERIDIAN_MODELS_API_KEY` | empty | Anthropic API key for the Models API model catalog (`GET /v1/models` at `api.anthropic.com`). Empty falls back to the Claude Code CLI probe. Kept in memory only, never logged, and not passed to Claude Code children. |
| `MERIDIAN_PROFILES` | empty | JSON array of `{"id", "oauthToken"}` (Claude setup-tokens); the first one serves. Kept in memory only and never logged. Invalid JSON, an empty `id` or `oauthToken`, or a repeated `id` stops startup. With none, `/v1/messages` answers `500`. |
| `MERIDIAN_PORT` | `3456` | |
| `MERIDIAN_HOST` | `0.0.0.0` | IPv4 only. |
| `MERIDIAN_MAX_CONCURRENT` | `10` | Turns in flight at once, a request's permit held from its wait to its end. |
| `BLOOD_MERIDIAN_QUEUE_WAIT_MS` | `300000` | How long a request may wait for its session, a process or a permit before a `503`. |
| `BLOOD_MERIDIAN_MAX_QUEUED` | `1024` | Most requests waiting at once; one more gets a `503` with `retry-after: 5`. |
| `MERIDIAN_SHUTDOWN_GRACE_MS` | `30000` | How long open requests get to finish after SIGTERM or SIGINT. |
| `MERIDIAN_IDLE_TIMEOUT_SECONDS` | `120` | How long a connection may take to send a request. |
| `MERIDIAN_UPSTREAM_IDLE_MS` | `90000` | A turn fails after this long without output from its process. |
| `BLOOD_MERIDIAN_CLAUDE_PATH` | `/usr/local/bin/claude` | The Claude Code CLI. |
| `BLOOD_MERIDIAN_WARM_PROCESSES` | `max(8, MERIDIAN_MAX_CONCURRENT)` | Most Claude Code processes alive at once. Parked processes hold slots, so a cap below `MERIDIAN_MAX_CONCURRENT` would leave turns waiting. Sessions with several lanes fill the pool faster, so a full pool may stop other sessions' parked processes, which then fork on their next turn. |
| `BLOOD_MERIDIAN_LANES_PER_SESSION` | `4` | Processes (lanes) one session holds on a full pool: a conversation and its subagents and side calls sharing one id. Soft: with an empty slot a session may go past it, and its idle lanes are then the first a full pool stops. |
| `BLOOD_MERIDIAN_PROCESS_IDLE_SECONDS` | `30` | An idle process (its turn ended, nothing parked) is stopped after this long unused. Short, because memory is the scarcer resource: a conversation that pauses frees its process and forks from its saved point next time. |
| `BLOOD_MERIDIAN_PARKED_IDLE_SECONDS` | `300` | A parked process (waiting for the client's tool results) is stopped after this long. Long enough for an OpenCode `task` subagent: in live traffic under 1% of next requests came later than 300 s, 5% later than 120 s. Once stopped, the results fork from the saved point. |
| `BLOOD_MERIDIAN_PROCESS_MAX_RSS_MB` | `1024` | A process whose resident memory is past this when a turn ends idle is stopped (recycled), and its next turn forks. `0` turns it off. |
| `MERIDIAN_CONFIG_DIR` | `$HOME/.config/meridian` | Each profile's `CLAUDE_CONFIG_DIR` is `<this>/profiles/<id>`, as in Meridian; the FIFOs go under `<this>/run`. |
| `MERIDIAN_WORKDIR` | empty | The CLI's working directory (it names the transcript directory); empty inherits ours. |
| `MERIDIAN_1M_CONTEXT_SUPPORT` | on | `0`, `false` or `no`: no `[1m]` aliases. |
| `MERIDIAN_OPUS_MODEL`, `MERIDIAN_FABLE_MODEL`, `MERIDIAN_SONNET_MODEL` | empty | `opus` / `fable` / `sonnet` opt those tiers out of `[1m]`. |
| `CLAUDE_CODE_DISABLE_1M_CONTEXT` | empty | `1` lists every model with a 200k context and sizes replays for 200k. |
| `MERIDIAN_DEFER_TOOL_THRESHOLD` | `15` | More OpenCode or generic tools than this defer behind ToolSearch; `0` never defers. |
| `MERIDIAN_REPLAY_BUDGET_TOKENS` | empty | Replaces the computed replay budget. |
| `MERIDIAN_SUPPRESS_SCRATCHPAD` | empty | `0` leaves Meridian's scratchpad note out of the system prompt. |
| `MERIDIAN_OPENCODE_SCRUB_MODE` | empty | `minimal`: opencode-scrub keeps the brand words. |
| `MERIDIAN_RETENTION_DAYS` | `30` | Transcripts and saved fork points unused this long are deleted. |
| `MERIDIAN_RETENTION_INTERVAL_HOURS` | `24` | Time between retention sweeps (the first runs at startup). Retention runs when `HOME` or `MERIDIAN_CONFIG_DIR` is set. |
| `MERIDIAN_HOST_ID` | empty | Read and checked; nothing uses it (one process, no cross-process locks). |
| `MERIDIAN_NO_FILE_CHANGES` | empty | Read and checked; the "Files changed" summary isn't implemented. |

- **Fallbacks:** as in Meridian, each `MERIDIAN_<X>` falls back to `CLAUDE_PROXY_<X>`, except `MERIDIAN_API_KEY`, `MERIDIAN_MODELS_API_KEY`, `MERIDIAN_PROFILES`, `MERIDIAN_SUPPRESS_SCRATCHPAD` and `MERIDIAN_OPENCODE_SCRUB_MODE`.
- **Bad values:** a port or host that doesn't parse stops startup; any other number that doesn't parse is replaced by its default, with a warning on stderr.
- **Limits:** requests may carry up to 64 MiB of body, 256 header lines and 64 KiB of head.

## Endpoints

- `GET /health` (no auth): `200 {"status":"healthy","version","backend":"claude","mode":"passthrough","claudeExecutable":{"path","source"},"processes":{"warm","busy","parked","idle","slots","lanesPerSession"},"models":{"source":"api"|"cli"|"builtin","cliVersion","count"}}`, `Cache-Control: no-store`. `models` says whether `/v1/models` serves the Models API catalog (`api`), the CLI's catalog (`cli`, with its version) or the built-in list (`builtin`).
- `GET /` (no auth): `{"status":"ok","service":"blood-meridian","format":"anthropic","endpoints":[...]}`.
- `GET /v1/models[?limit=&after_id=&before_id=]`: Anthropic's list shape, `{"data":[{"type":"model","id","display_name","created_at","max_input_tokens"}],"has_more","first_id","last_id"}`.
  - It lists the probe's catalog (from the Models API or the CLI) once a probe has succeeded: each model id it reports, in its order, with its display name and context window (200k when it had none). Until then it lists the 15 Claude models Meridian 1.101.0 lists, in its order. `limit` is 1 to 1000, default 20; an `after_id` or `before_id` the current list doesn't hold gives an empty page.
  - `created_at` is the time of the request, as Meridian's `created` is.
  - In the built-in list, `max_input_tokens` is 1M or 200k as Meridian reports it, except `claude-opus-4-6`, which is always 200k here: Meridian gives it 1M only on Max, Team and Enterprise plans. `CLAUDE_CODE_DISABLE_1M_CONTEXT=1` caps every model at 200k.
  - A versioned id the list doesn't hold is still served by `/v1/messages`: it is pinned as above.
- `POST /v1/messages`, `POST /messages`: above.
- `GET /telemetry/requests?limit=&since=&model=&hops=` and `GET /telemetry/logs?limit=&since=&category=`: JSON arrays, newest first, of Meridian's `RequestMetric` rows (ring of 1000) and `DiagnosticLog` entries (ring of 500), both in memory.
  - `limit` defaults to 50 (requests) or 100 (logs) and is capped at 500. A `limit` or `since` that isn't a whole number counts as absent.
  - `since` is epoch ms, inclusive, and a read stops at the first entry older than it, as Meridian's does.
  - `hops` is accepted and ignored (one profile, so no route chains).
  - Sextant reads both (see `quota-service/README.md`).
- Anything else: `404 {"error":{"type":"not_found","message":"Endpoint not supported: <METHOD> <path>"}}`, after auth for paths under `/v1/`, `/messages` and `/telemetry`.

## Open checks for the live canary

These can only be confirmed against the real CLI and a real model:

- **Effort:** `apply_flag_settings {effortLevel}` changes effort on a live process.
- **Input flags:** `client_composed: true` on our user messages is accepted (it skips `@path` expansion and turn-start attachments).
- **Parked calls:**
  - The result the CLI writes after interrupting a parked call: a cancelled `mcp_message`, then `error_during_execution`.
  - A parked `tools/call` survives a long wait (`MCP_TOOL_TIMEOUT` defaults to about 28 h).
  - Text sent with tool results is delivered with `priority: "next"` before them.
- **Settings and flags:** the CLI honours `advisorModel` from `--settings`; `--system-prompt-snapshot off` keeps per-session prompts; and no `--thinking` flag leaves the CLI's default as Meridian's SDK did.
- **Forking:** a compaction child can fork its parent's transcript while the parent's process is alive (`--resume-session-at` should cut it at the saved entry).
- **Forking from a parked point:** after a parked process times out (it is interrupted first), the CLI accepts `--resume-session-at <the assistant entry whose tool_use has no result>` followed by our tool_results. If it doesn't, the API's pairing error should drop that saved point (`502`, then a replay); check the error text matches `tool_use`/`tool_result`.
- **Usage:** the real API's `message_start` and `message_delta` carry the 5m/1h split and `iterations`, which pass through untouched.
- **Errors:** the CLI's synthetic messages, `rate_limit_event` (`resetsAt` in seconds) and `api_retry` give the text `classify` expects. Crash reasons carry no exit code yet, so exits 143 and 137 map to `503` only when the text names them.
- **Structured output:** the CLI registers its StructuredOutput tool and emits `structured_output` under `--tools ""`, as it did through the SDK.
- **ToolSearch:** deferral with our MCP server (`_meta["anthropic/alwaysLoad"]` on core tools) behaves as it did through the SDK.
- **Billing:** the `sdk-ts` entrypoint keeps billing as Meridian's children were billed.
