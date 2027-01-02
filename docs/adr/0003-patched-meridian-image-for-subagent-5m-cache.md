# Patched Meridian image so subagents use a 5m prompt cache

_Superseded: the stack no longer builds or deploys Meridian, and `meridian/` is gone. Blood Meridian serves every Claude request ([ADR 0010](0010-blood-meridian-one-claude-code-process-per-session.md)) and applies the same rule when it starts a subagent or compaction Session's process. Kept as history._

The chart runs our own Meridian image, `ghcr.io/jonmast/meridian`, instead of upstream's. It is upstream's pinned `ghcr.io/rynfar/meridian` image with one line of its bundled server patched at build time (`meridian/`): when a request is a subagent (`x-meridian-source: subagent-*` or `x-opencode-agent-mode: subagent`, Meridian's own `isSubagentRequest`), the Claude Code CLI process it starts gets `CLAUDE_CODE_PROMPT_CACHE_TTL=5m`. Main-thread requests are untouched and keep the CLI's default, a 1h TTL on a subscription. Without the patch every OpenCode subagent request also writes the cache at 1h, at 2x base input instead of 1.25x, although its turns come seconds apart and a 5m cache stays warm for the whole tool loop.

Compaction (`x-meridian-source: fork-compaction`, which both Client Plugins send) gets the 5m TTL too. It resumes the conversation, so it reads the history from the main thread's cache, and only its short tail (the summary prompt) is written. Nothing reuses that tail, so the cheapest write is the right one. Turning caching off for compaction would be worse: the CLI does it by sending no cache breakpoints, and with no breakpoint the API doesn't read the cache either, so the whole history would be billed as uncached input. OpenCode makes the same choice for its own compaction: it keeps caching on and sends the conversation unchanged so the summary reads its cache. Compaction uses a `fork-` source rather than `subagent-` because a `subagent-` source drops it to the 200k tier, too small for the history of a 1M conversation, so Meridian's `isSubagentRequest` doesn't cover it and the patch matches the source itself.

Setting the TTL per request is safe because Meridian starts a fresh CLI process for every request (`query()` per request, closed when it ends) and passes it the per-request `envOverrides`, added last so they win over the pod's env. The CLI reads `CLAUDE_CODE_PROMPT_CACHE_TTL` for Meridian's `sdk` query source. Checked against Meridian 1.77.1 and its bundled Claude Code 2.1.280.

## Considered Options

- **A Meridian plugin (`MERIDIAN_PLUGINS`):** not possible. The plugin request context has no env field, and Meridian reads back none of the fields that could carry one. Changing `process.env` from a plugin would race between concurrent requests.
- **A second Meridian profile for subagents, chosen with `x-meridian-profile`:** not possible. A profile's env only holds credentials (`CLAUDE_CONFIG_DIR`, a token, an API key or base URL).
- **`CLAUDE_CODE_PROMPT_CACHE_TTL=5m` or `promptCacheTtl` chart-wide:** rejected. Main threads would lose the 1h cache that pays off across breaks.
- **`CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL` / `subagentPromptCacheTtl`:** no effect. They only cover the CLI's own Agent-tool subagents, which passthrough mode never starts.
- **Rebuilding Meridian from source with the patch applied:** rejected. Upstream's Dockerfile uses unpinned base images and an unfrozen `bun install`, so the build wouldn't reproduce upstream's image or its pinned CLI version.
- **Upstream PR only, keep the stock image:** rejected for now. Upstream `rynfar/meridian` has nothing on a per-request TTL, and we'd have no fix while waiting.

## Consequences

- The patch matches one exact line of Meridian's bundled output. A Meridian bump that moves or renames it fails the image build in CI, so Renovate's Meridian PRs go red instead of shipping unpatched. To fix it, find the new line and update the anchor in `meridian/patch-subagent-cache-ttl.mjs`.
- The Meridian image is released at the release version like our other images (ADR 0002). The first release that ships it needs the `meridian` GHCR package made public before `k8s-conf` can pull it.
- `scripts/smoke-test-meridian.sh` checks the env each request's CLI process gets, using a fake CLI. It relies on how Meridian finds its CLI binary, so a Meridian change there can break the smoke test without breaking the patch.
- The CLI supports only one TTL per request, so subagents can't keep their system prompt at 1h and their messages at 5m.
- A same-type subagent started 5 to 60 minutes after another now rewrites its prefix at 1.25x rather than reading it at 0.05x. After rollout, check the response `usage.cache_creation` split: subagent requests should show `ephemeral_5m_input_tokens` and no 1h writes, main-thread requests still 1h. Then compare subagent cache reads and writes over about a day before and after; that decides whether we keep the patch.
- Drop the patch and go back to the upstream image if upstream adds a per-request TTL or the comparison shows 5m costs more.

See [Look into patching Meridian so OpenCode subagents use a 5m prompt cache](https://github.com/jonmast/bifrost-meridian/issues/72).
