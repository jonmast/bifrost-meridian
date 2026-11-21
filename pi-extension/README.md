# Pi extension

The Client Plugin for [Pi](https://pi.dev) (0.99.x), mirroring the [OpenCode Client Plugin](../client-plugin/README.md). It:

- registers one provider, `bifrost`, with a model per Gateway model:
  - Claude through Meridian, on `<gateway>/anthropic_passthrough`: `bifrost/anthropic/claude-sonnet-4-6`. Requests name the bare ID, which is all Meridian knows.
  - OpenCode Go, on `<gateway>/v1`: `bifrost/opencode-go/glm-5.3`, sent as `opencode-go/glm-5.3`.
  - GitHub Copilot, on `<gateway>/v1`: `bifrost/github-copilot/gpt-5.5`, sent as `github-copilot/gpt-5.5`.
  - OpenCode's Jev classifiers, on the Gateway's System One route `<gateway>/typesafe/v1/systemone`: `opencode-jev/jev-1.13` and `opencode-jev/jev-1.13-free`. They are hardcoded in `src/models.ts`, because the Gateway can't list them (see the chart's `opencode-jev` provider), so keep them in step with the chart. Classifiers don't appear in `/model`; Pi's `codemode` reaches them with `models.getModelOfType("classifier", "bifrost", "opencode-jev/jev-1.13")` and `models.classify()`.

  One provider means one Virtual Key and one `/login` for every Upstream. Model IDs keep the Gateway's Upstream prefix because several Upstreams serve the same bare IDs.
- discovers models live from `<gateway>/v1/models`, and fills in names and limits from models.dev. Claude models take how to ask for thinking (adaptive thinking, effort levels) from Pi's own Anthropic catalog when it knows the model. Their prompt-cache lifetimes are left out, so Pi doesn't warm caches through Meridian.
- maps Go models' reasoning-effort levels (models.dev `reasoning_options`, falling back to the static table in `client-shared/src/variants.ts`) onto Pi's thinking levels. Each level is sent as `reasoning_effort`, and levels a model doesn't offer are unavailable. Copilot models use the same mapping, with models.dev as the only source.
- caches the catalog in `~/.pi/agent/bifrost/catalog.json` and revalidates it when a session starts and then every 5 minutes. When the Gateway or models.dev is down, Pi starts with the cached catalog, and known models keep their metadata and thinking levels. With no cache, loading waits up to 3 seconds for the first discovery.
- authenticates with a **Pocket ID** sign-in or a **Virtual Key**, both stored by Pi (`/login`, in `~/.pi/agent/auth.json`), falling back to `BIFROST_API_KEY`. Pi sends the Pocket ID token or the key as `x-api-key` to the Claude route and as `Authorization: Bearer` to the OpenAI-compatible routes. Neither is ever written to the catalog cache.
- gives Claude requests Meridian's `pi` identity. Meridian picks its `pi` adapter only from `x-meridian-agent: pi`. Every request carries it and keys its session with `x-session-affinity: <Pi session ID>`, so Meridian resumes Pi sessions. Two kinds of request also get `x-meridian-source`:
  - Compaction summaries (requests in the current session with prompt caching off) get `fork-compaction`, which keeps the conversation's model tier, and stay in the session, as in the OpenCode Client Plugin.
  - [pi-subagents](https://github.com/nicobailon/pi-subagents) children get `subagent-pi`, which selects the subagent tier and an independent session. A child is detected two ways. In-process children stream through this provider under their own session ID, so any request for a session other than the one that last started counts as a child. Async children run in a process where pi-subagents sets `PI_SUBAGENT_CHILD=1`. pi-subagents doesn't expose a child's agent name, so every child uses `pi`. Branch summaries, which get a fresh session ID, are detached the same way.

  Go requests get `x-opencode-session` and `x-opencode-client: pi` instead, for opencode.ai's sticky routing.
- labels every Claude, Go and Copilot request for Sextant (ADR 0005). Each HTTP attempt, retries included, gets a fresh `x-request-id`, which the Gateway's log and Meridian both use as the request's ID. `x-bf-session-id` names the Pi session, and an in-process child also gets `x-bf-lh-parent-session-id` naming the session that spawned it (an async child's parent is unknown). The Gateway logs these two and never forwards them.
- forwards the chosen effort on Claude requests. pi-ai hard-codes the top-level `output_config.effort` to `"high"` for models with mid-conversation effort switching (Opus 5.x, Sonnet 5.5, Fable 5.1) and puts the real level in the last `role: "system"` entry. Meridian 1.77.1 reads the top-level value first, so the level never reaches Claude Code without this fix. The extension moves the chosen level to the top, so Meridian passes it as `--effort` and the `system` entries are kept.
- adds Anthropic's advisor tool to Claude requests when a session uses it, as the OpenCode Client Plugin does: Meridian turns an `advisor_20260301` tool in `tools` into the Agent SDK's `advisorModel`, so the Claude model checks with a stronger model (`advisorModel`, default `claude-opus-5-5`) before it acts. Only the session's primary turns carry it: compaction summaries, pi-subagents children and requests whose model is the advisor's own don't. `/advisor` turns it on or off for the session, and `/advisor on` and `/advisor off` set it outright. The choice is recorded as a custom entry in the session's branch, so a resumed session keeps it and moving to another branch with `/tree` takes up that branch's choice; a session with no choice follows the `advisor` option, off by default. In Pi's TUI the footer shows `advisor <model>` while a Bifrost Claude model other than the advisor's own uses it. Advisor passes are billed at the advisor model's rate.
- adds `/quota`. It calls `POST <quota>/v1/quota/refresh`, then shows `GET /v1/quota` in an overlay like the OpenCode Client Plugin's dialog: each Upstream's windows against an even pace, with verdict, reset, how far ahead of or behind pace, projected exhaustion and the projection at reset, and the stale, last-error and not-fresh states; then today's Gateway traffic from `/v1/usage/summary`, left out if that call fails. Esc, Enter or `q` closes it. Outside Pi's TUI (print and JSON modes, and RPC, which can't draw components) it prints the reading as text instead, with confidence and the seeded state. While Pi has a UI, it notifies when a window's verdict changes; a worsening is reported at once, an easing only once the projection is 5 points below the current verdict's threshold, so a projection hovering on a threshold doesn't notify on every poll. An Upstream's warning, such as a Claude login about to expire, is shown in the overlay and notified once. Quota calls never run on the request path, and a Telemetry Hub outage is reported as an error.
- shows a cache status in Pi's footer for the session being viewed, like the OpenCode Client Plugin's cache widget: the time since its last Bifrost request over its prompt cache TTL, ticking every second, coloured by where it stands against its **Cache Expiry**: `cache 12m 04s / 1h` green while **Warm**, amber while **Cooling** (the last tenth of the TTL), red and struck through once **Cold**. The count restarts as soon as a Bifrost reply finishes, and a resumed session starts from its newest Bifrost reply in the branch. Failed and aborted replies don't count, as Sextant leaves out failed requests. The TTL comes from Sextant's open `GET <quota>/v1/cache/{session}` (ADR 0006), keyed by the Pi session ID the extension already sends as `x-bf-session-id`. It's fetched when a session starts and again 35 s after a reply, once Sextant has copied it; later replies don't push that back, so an agent loop still refetches. Without a known TTL (Sextant doesn't know the session yet, or is down) the count runs over `?` in muted italics. A **Cache Miss** (the reply read less than the one before it left in the cache, Sextant's rule) is added in red with the tokens re-written: ` · miss 84k` at once, ` · miss Expired 84k` once Sextant reports its **Miss Cause**. Replies from in-process pi-subagents children, which have their own session IDs, and from other providers leave it alone. A session with no Bifrost request shows no status at all. Under 120 terminal columns it drops the `cache` label and the miss's tokens, and under 90 it keeps only the elapsed time's largest unit and a bare miss (`12m · miss`). It runs only in Pi's TUI, not in RPC, print or JSON mode, and not in a pi-subagents runner process, and it adds nothing to the conversation.

## Install

Each release `vX.Y.Z` publishes `@jonmast/pi-bifrost@X.Y.Z` to GitHub Packages npm, alongside the OpenCode Client Plugin. Point the `@jonmast` scope at GitHub Packages in `~/.npmrc` with a `read:packages` token, as for the [OpenCode Client Plugin](../client-plugin/README.md#install). Then install the release you deploy:

```sh
pi install npm:@jonmast/pi-bifrost@1.4.0
```

To run from a checkout instead, build it and pass the package directory:

```sh
bun install          # from the repo root: one Bun workspace
cd pi-extension
bun run build
pi -e "$PWD"         # or: pi install "$PWD"
```

## Sign in

### With Pocket ID

Run `/login` in Pi, pick **Bifrost Gateway**, then **Sign in with Pocket ID**. Pi asks how to sign in. With **Browser on this machine**, Pi shows the Pocket ID URL; approve the sign-in in your browser, which returns to a one-off callback on `127.0.0.1`. The models appear as soon as the sign-in completes. This is the same login as the OpenCode Client Plugin's, through the shared code in `client-shared/src/pocket-id.ts`: OIDC with PKCE (or the device authorization grant), with the Gateway named as the `resource` on every request.

**Device code** is for SSH sessions with no local browser. Pi shows a code and Pocket ID's verification URL; enter the code on a phone or laptop and Pi finishes on its own, polling at the interval Pocket ID asks for and backing off when Pocket ID says `slow_down`. A poll that fails on the network or with a 5xx is retried at the same interval. A denied or expired code ends the login with an error. The tokens are the same as a browser sign-in's, so refresh and requests work the same way.

Pi stores the token and refreshes it itself when it is due within 5 minutes; in a session, discovery uses the token Pi resolves. The discovery that runs before the first session can't reach Pi's credential store, so it uses the stored access token only while it is still valid. An expired token is left to the session: that discovery is skipped, and the first session refreshes the token in Pi's store and discovers with it. When Pocket ID refuses the refresh, or the Gateway refuses the token, requests fail with a message telling you to sign in with Pocket ID again rather than a bare 401, and discovery logs the same message. A 401 saying `virtual key is required` is the exception: the Gateway's pocket-id Plugin is off, signing in again can't fix that, so the message says so and suggests asking the Gateway's operator or using a Virtual Key.

The Gateway names the Virtual Key it keeps for a Pocket ID login after the user, the client and this machine. Pi sends the machine as `x-bifrost-machine` on every Claude and Go request and every discovery, whatever the credential: the hostname without its domain, lowercased, with anything but letters, digits and `-` turned into `-`. Set the `machine` option when the hostname isn't stable (a container's changes on every start), or to give several machines one name and so one Virtual Key.

Pi signs in as its own Pocket ID client, `432b337d-2b69-44b0-9bf2-462f7d455771`. Set the `pocketIDClientID` option (below) only to sign in as another client.

### With a Virtual Key

Create a Virtual Key for Pi in the Gateway dashboard, then run `/login` in Pi, pick **Bifrost Gateway**, then **Sign in with an API key** (Pi's label), and paste the key. Or export `BIFROST_API_KEY` in the environment Pi runs in. A `!command` key in `auth.json` works for requests and for the revalidation in a session. The discovery that runs before the first session needs a literal key or `BIFROST_API_KEY`.

## Options

Options go in `~/.pi/agent/bifrost.json` (`$PI_CODING_AGENT_DIR/bifrost.json`), with the OpenCode Client Plugin's names and defaults:

```json
{
  "gatewayURL": "https://bifrost.homelab.jonmast.com",
  "quotaURL": "https://quota.homelab.jonmast.com"
}
```

| Option | Default | Meaning |
|---|---|---|
| `gatewayURL` | `https://bifrost.homelab.jonmast.com` | Gateway base URL |
| `quotaURL` | `https://quota.homelab.jonmast.com` | Telemetry Hub base URL |
| `advisor` | `false` | Whether a session with no `/advisor` choice of its own uses the advisor |
| `advisorModel` | `claude-opus-5-5` | The model that advises Claude, as Meridian names it |
| `quotaPollMs` | `60000` | How often verdicts are checked for the change notification; `0` turns it off |
| `quotaTimeoutMs` | `10000` | Timeout for each Telemetry Hub request (`0` means the default) |
| `modelMetadataURL` | `https://models.dev/api.json` | models.dev-compatible metadata; `false` skips it |
| `refreshMs` | `300000` | Background revalidation interval, ±10%; `0` turns polling off. A Pi process skips a discovery another made within 80% of it with the same credential |
| `coldWaitMs` | `3000` | How long loading with no cache waits for the first discovery |
| `startupJitterMs` | `10000` | Longest random wait before a session with a cached catalog revalidates it, so Pi processes resuming together share one discovery |
| `discoveryTimeoutMs` | `10000` | Timeout for each discovery request (`0` means the default) |
| `pocketIDIssuer` | `https://id.jonmast.com` | Pocket ID issuer for sign-in |
| `pocketIDClientID` | `432b337d-2b69-44b0-9bf2-462f7d455771` | Client ID of Pi's client in Pocket ID |
| `pocketIDResource` | `https://bifrost.homelab.jonmast.com` | The Gateway's API resource in Pocket ID, which every token is issued for |
| `machine` | the hostname, without its domain | This machine's name for the Gateway, sent as `x-bifrost-machine`, cleaned up the same way (dots become `-`). A name with no letters or digits sends no header, rather than the hostname |

Discovery failures are logged to stderr once when they start and once when they recover.

## Develop

Discovery, the Go reasoning variants, the Telemetry Hub client, the cache view and the Quota meters live in `client-shared/`, shared with the OpenCode Client Plugin; the build bundles them, while `@earendil-works/*` (including `pi-tui`, for the Quota overlay) come from Pi at runtime. From the repo root:

```sh
bun install
cd pi-extension
bun run typecheck
bun test ./src
```

The tests load the extension into a fake Pi host against a stub Gateway, models.dev, Telemetry Hub and Pocket ID over HTTP, sign in through the provider's `oauth.login` with a scripted browser, and send real requests through pi-ai with the provider it registers. The host's theme styles with real SGR sequences, so the cache status and the overlay's rendered lines are checked as Pi's width helpers measure them. The fake host resolves pi-ai from `node_modules`, which an installed extension doesn't have, so another test builds the extension and checks that it imports only the modules Pi's extension loader provides. `scripts/check.sh pi-extension`, from the repo root, runs the same steps CI does (with a frozen lockfile).
