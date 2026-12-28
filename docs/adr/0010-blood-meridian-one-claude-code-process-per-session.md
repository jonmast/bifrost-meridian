# Blood Meridian: our own Meridian, one Claude Code process per Session

We build Blood Meridian (`blood-meridian/`), a reimplementation of the Meridian Upstream in [Blood](https://github.com/anomalyco/blood) that keeps one Claude Code CLI process per **Session** instead of starting one per request. It serves what this stack uses of Meridian (`/v1/messages`, `/v1/models`, `/health`, `/telemetry/*`) to the same clients, and runs beside Meridian behind the chart's `anthropic-upstream` Service.

Meridian starts a fresh CLI process for every HTTP request (ADR 0003 relied on that). Measured on the production pod over 12 days of uptime, each spawn costs about 2.4 CPU-seconds (2.1 to 2.8) and about 200 MB of RSS for a process that lives only for its request, and those processes are about 54% of the pod's CPU. Client tool calls make it worse: Meridian ends each turn at the first tool call (`--max-turns 1` and a hook that denies the call) and resumes the next request from the transcript with a fork, so the CLI session ID changes on every tool round and every round pays a fresh spawn. Our two patches to Meridian's bundled output (ADR 0003's TTL and the Pi tool-changes fix) match exact lines, and both anchors break on the 1.101 bump.

## Decision

- **Process reuse.** A Session's process takes turn after turn. A client tool call is parked (the CLI's MCP `tools/call` is held) and answered by the next request's `tool_result`s, so the same CLI turn goes on. A request whose history doesn't continue the live process forks from a saved point, or replays the history as text. A warm-process cap and idle eviction bound memory, which now scales with warm Sessions rather than requests in flight.
- **Session ID required.** Requests are routed by the client's Session ID (`x-opencode-session`, `x-session-affinity`, `x-session-id`); without one the answer is `400`. Detached one-shots (an `x-meridian-source: subagent-*` request with no Session ID, such as OpenCode's title and summary calls, whose session headers the Client Plugin strips on purpose) are exempt: each runs on a process of its own that is never routed to again.
- **Built-in scrubs, no plugin API.** The three `MERIDIAN_PLUGINS` scrubs the chart installed (opencode-scrub, pi-scrub, hermes-scrub) are ported as built-in transforms, tested against the plugins' own code.
- **Built-in retention.** The transcript sweep runs in the server; the chart's Node `retention` sidecar isn't needed.
- **Environment allowlist.** The CLI gets `PATH`, `HOME`, locale, proxy and CA variables and what it needs to run, never `MERIDIAN_*`, `MERIDIAN_PROFILES` or the API key, which Meridian's children inherit.
- **Same entrypoint.** The CLI runs with `CLAUDE_CODE_ENTRYPOINT=sdk-ts`, as Meridian's Agent SDK children do, at the same pinned CLI version, so subscription billing stays as it is.
- **Side by side.** The chart deploys Blood Meridian off by default. `anthropicUpstream` picks whether the `anthropic-upstream` Service, which the Gateway's `anthropic` provider and Sextant both call, selects Meridian or Blood Meridian. Meridian keeps running either way, so rollback is a values change.

ADR 0003's rule is carried over: subagent and compaction Sessions get `CLAUDE_CODE_PROMPT_CACHE_TTL=5m`, now set when their process starts, since a process serves one Session of one kind. ADR 0003 still stands for Meridian while it runs.

## Considered Options

- **Stay on Meridian:** rejected. It keeps the per-request spawn cost and the session-ID churn, and every Meridian bump means re-anchoring our patches.
- **dario** (`askalf/dario`, a subscription proxy that calls Anthropic's API directly in Claude Code's wire shape, without the CLI): rejected. Imitating the CLI's requests instead of running the CLI is a larger terms-of-service risk, and subscription billing holds only as long as the imitation passes.
- **Client-native providers** (each client signs in to Claude itself, without an Upstream): rejected. Requests would bypass the Gateway, so no Virtual Key attribution, Gateway logs or Sextant join, and each machine would hold its own Claude login.
- **Routing by history hash** (find a Session's process from a fingerprint of its messages, as Meridian falls back to): rejected. A required Session id is simpler: a direct lookup instead of a global index. And two Sessions with the same opening, such as subagents started with the same prompt, can't be told apart, and a wrong match silently continues the wrong process. History is still checked, but only within the named Session.

## Consequences

- Blood is pre-alpha (0.0.25, "do not use in production", TLS unaudited). Blood Meridian serves plain HTTP on a ClusterIP only; the CLI does TLS to Anthropic itself. A panic kills the whole server, so input is validated before any operation that can trap. The toolchain is pinned in `blood-meridian/scripts/blood`, and the image builds with `BLOOD_CPU=generic` because some nodes lack AVX2.
- Hermes sends no Session ID, and its Anthropic client takes only static extra headers, so a fixed `x-session-id` would put every Hermes conversation in one Session. That has to be settled before the switch; until then Hermes gets `400`s from Blood Meridian.
- Saved fork points live in memory. After a restart each Session replays its history as text once, then runs on a process again. A restart is also an outage, as with Meridian (one replica, `Recreate`).
- Sextant's alert levels shift. `sdkSessionId` stays the same across a Session's continued turns, so more turns have a previous row: `cache_miss` alerts that were mostly `warn` become `error`, and `context_spike` and `output_explosion` can fire. Hermes and other unrecognised clients report adapter `generic`, not `opencode`. After a switch Sextant reads Blood Meridian's in-memory telemetry, not Meridian's.
- Some behaviour can only be checked live, in the canary: effort changes on a live process, parked calls surviving long waits and interrupts, compaction forking a live parent's transcript, the 5m/1h usage split, error texts, structured output, ToolSearch deferral, and that `sdk-ts` bills as before. The list is in `blood-meridian/README.md`.
- Meridian features this stack doesn't use aren't implemented (multi-profile routing, task budgets, internal retries, `/v1/usage/*` and others). Using one means adding it to Blood Meridian or switching back.
- Blood Meridian pins its own Claude Code CLI version, so CLI bumps are ours to make; Meridian's pin no longer decides it.
