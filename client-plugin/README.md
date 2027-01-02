# OpenCode Client Plugin

An OpenCode 2.x Client Plugin for the Gateway. It replaces `@jonmast/opencode-cliproxyapi`. It:

- registers these providers:
  - `bifrost-claude`: Claude through Blood Meridian, on `<gateway>/anthropic_passthrough/v1`, with unprefixed model IDs (`claude-sonnet-4-6`).
  - `opencode-bifrost-go`: OpenCode Go, on `<gateway>/v1`, with models sent as `opencode-go/<model>`. The ID starts with `opencode` so that OpenCode sends its `x-opencode-*` headers (bifrost#6815).
  - `bifrost-copilot`: GitHub Copilot, on `<gateway>/v1`, with models sent as `github-copilot/<model>`.
  - `bifrost-jev`: OpenCode Go's Jev decision model (`jev-1.14`, sent as `opencode-jev/<model>`), on the Gateway's System One route `<gateway>/typesafe/v1/systemone` through OpenCode's `@opencode/ai/providers/typesafe-ai/decisions` package. They are hardcoded in `src/catalog.ts` and registered without discovery, because the Gateway can't list them (see the chart's `opencode-jev` provider), so keep them in step with the chart. OpenCode calls them through its experimental `POST /api/experimental/generate/decisions`. That runs no plugin hook, so OpenCode resolves the credential through the integration itself, the machine goes as a provider header, and the request carries no `x-request-id`.
  - `bifrost-images`: OpenCode Console's `gemini-nano-banana-2.1` image model (Nano Banana 2.1, sent as `opencode-images/<model>`), on `<gateway>/v1` as an OpenAI-compatible image model, so OpenCode's experimental `generate_image` tool offers it. It is hardcoded in `src/catalog.ts` and registered without discovery, because the Console model list omits image models (see the chart's `opencode-images` provider), so keep it in step with the chart. Images bill pay-per-image to the Console balance, not the Go allowance. Image requests run no plugin hook either, so the machine goes as a provider header and the credential comes from the integration. OpenCode auto-selects it when it is the only image model; pin it with `experimental.image_generate.model` set to `bifrost-images/gemini-nano-banana-2.1`.
- discovers models live from `<gateway>/v1/models`, and fills in names and limits from models.dev.
- gives Go models reasoning-effort variants (sent as `reasoning_effort`) from models.dev's `reasoning_options`, falling back to a static table in `client-shared/src/variants.ts` when models.dev is unreachable or doesn't know the model. The Gateway's `/v1/models` carries no reasoning data for `opencode-go/*`, so it isn't a source. Copilot models use models.dev only, with no fallback: the Go table is snapshotted from a different catalog, and a bare ID both Upstreams serve would get the wrong levels.
- gives Claude models reasoning-effort variants from models.dev's `reasoning_options` too, sent as `output_config.effort`, which Meridian passes to Claude Code as `--effort`. There's no fallback table: models that models.dev lists with budget tokens only, or doesn't know, get no variants.
- asks for thinking summaries on Claude requests. Current Claude models return thinking blocks with no text unless the request names a `display`, so the plugin sends `x-opencode-thinking: {"type":"adaptive","display":"summarized"}`, which Meridian reads ahead of the body's `thinking`. A request that already carries the header keeps its own. Effort still sets how much the model thinks.
- caches the catalog in plugin storage and revalidates it in the background (every 5 minutes). When the Gateway or models.dev is down, OpenCode starts with the cached catalog, and known models keep their metadata and variants.
- authenticates with a Pocket ID login or a pasted **Virtual Key**, both held by OpenCode (`opencode auth login`). The Anthropic SDK sends the credential as `x-api-key` and the OpenAI-compatible SDK as `Authorization: Bearer`. Neither is ever written to the catalog cache.
- adds `x-opencode-session` to every request to the OpenAI-compatible providers, so Meridian can resume sessions and opencode.ai can route stickily. On Claude requests it also sends Meridian's OpenCode identity — `x-opencode-agent-mode`, `x-opencode-agent-name` and `x-meridian-source` — so subagents get their own `session#agent` key and the 200k tier, and hidden `title`/`summary` one-shots are detached from the visible conversation instead of advancing it. The `bifrost-claude` provider also carries default headers `x-opencode-agent-mode: subagent` and `x-opencode-agent-name: generate`, for requests from OpenCode's stateless generate API (`POST /api/experimental/generate` and `/generate/text`, used by OpenChamber's session recaps), which runs no plugin hook. Without them Meridian treats each such request as a client without its plugin and warns once per request, since each has a fresh session ID. With them it keys the request `<session>#generate` with the 200k tier, and our patched Meridian (ADR 0003) gives it the 5m cache TTL. A Session request's own headers, set by the `model.request` hook, override the defaults. This relies on OpenCode merging request headers over provider defaults, which it does but doesn't document. Meridian's stock OpenCode plugin only sets headers from hooks, so it leaves these requests plugin-less. A generate request has no `x-request-id`, `x-bf-session-id` or parent Session header either, since those need a per-request value only a hook can give, so Sextant can't join it across the Gateway and Meridian.
- labels requests to every provider it owns for Sextant (ADR 0005). Each HTTP attempt, retries included, gets a fresh `x-request-id`, which the Gateway's log and Meridian both use as the request's ID. A request in a Session also gets `x-bf-session-id` naming it and, for a subagent's Session, `x-bf-lh-parent-session-id` naming the Session that spawned it, taken from OpenCode's own parent header, which is removed from Claude requests. The Gateway logs these two and never forwards them.
- waits out a Claude rate limit for as long as Meridian says. Meridian streams the limit as an SSE `error` frame on a 200, so instead of a `Retry-After` header it gives the seconds to wait in the frame's `error.retry_after`. OpenCode only reads the header and would retry on its own backoff (about 80 s in all) before failing. On `bifrost-claude` the plugin's `retry` hook stretches each retry to that wait. It never shortens a longer wait OpenCode chose, never retries what OpenCode gave up on, and leaves errors without the field alone. Meridian caps the wait at 24 h, and interrupting the Session stops it.
- waits out a Gateway restart. A 503 usually means the Gateway's pod is down. OpenCode already retries it ten times, but its backoff (2 s doubling, capped at 10 s a gap) ends in about 84 s, long before a pod is back, and the Session then fails. On every provider it owns the plugin's `retry` hook stretches those retries on a 503 to 15 s, 30 s, 60 s, 120 s and 240 s, then 5 min each (doubling, capped at 5 min, each cut by up to a quarter at random so clients don't return together), about 33 minutes in all. OpenCode keeps the retry count, so an outage past that still fails the Session. It never shortens a longer wait OpenCode chose, never retries what OpenCode gave up on, and leaves other statuses alone. Interrupting the Session stops the wait.
- adds Anthropic's advisor tool to Claude requests when a Session uses it. Meridian turns an `advisor_20260301` tool in `tools` into the Agent SDK's `advisorModel`: the Claude model checks with a stronger model (`advisorModel`, default `claude-opus-5-5`) before it acts, and gets 3 more steps per turn to do it. OpenCode can't declare the tool itself, so the `http.request` hook adds it to the body. Only primary turns of a top-level Session carry it: subagents, child Sessions, compaction and the hidden title and generate one-shots don't, and neither does a request whose model is the advisor's own. A Session the plugin can't read in time keeps its last known answer, and gets no advisor if it has none. `/advisor` in the TUI (also in the command palette) turns it on or off for the Session being viewed, and `/advisor on` and `/advisor off` set it outright. The choice is kept in the Session's metadata (`bifrostAdvisor`), so it survives restarts; a Session with no choice follows the `advisor` option, off by default. While a Claude Session uses it, the prompt footer shows `advisor <model>`, except with the advisor's own model selected. Advisor passes are billed at the advisor model's rate.
- shows **Quota** in the TUI (the package's `tui` entry): `/quota` (also in the command palette) calls `POST <quota>/v1/quota/refresh`, then shows `GET /v1/quota` in a dialog. Each Upstream's windows are shown against an even pace, followed by today's Gateway traffic from `/v1/usage/summary`. The traffic is best-effort: if that call fails, the dialog leaves it out. A toast appears when a window's verdict changes; a worsening is reported at once, an easing only once the projection is 5 points below the current verdict's threshold, so a projection hovering on a threshold doesn't toast on every poll. An Upstream's warning, such as a Claude login about to expire, is shown in the dialog and toasted once. Quota calls never run on the request path, and a Quota Service outage is shown as an error toast.
- shows a cache widget in the prompt footer for the Session being viewed: the time since its last request over its prompt cache TTL, ticking every second, coloured by where it stands against its **Cache Expiry** like Sextant's panel: `cache 12m 04s / 1h` green while **Warm**, amber while **Cooling** (the last tenth of the TTL), red and struck through once **Cold**. The count restarts as soon as OpenCode reports a step ended, and a Session shown before any step ended in this TUI starts from its newest assistant message. The TTL comes from Sextant's open `GET <quota>/v1/cache/{session}` (ADR 0006), fetched when a Session is shown and again 35 s after a step, once Sextant has copied it; later steps don't push that back, so an agent loop still refetches. Without a known TTL (not a Claude Session, Sextant doesn't know it yet, or Sextant is down) the count runs over `?` in muted italics, with no toast; a Session with no request yet shows `cache —`. When the last request was a **Cache Miss** (it read less than the request before it left in the cache, Sextant's rule) the widget adds it in red with the tokens re-written: ` · miss 84k` as soon as the step ends, ` · miss Expired 84k` once Sextant reports its **Miss Cause**. A following hit clears it. In a terminal under 120 columns it drops the `cache` label and the miss's tokens (`12m 04s / 1h · miss Expired`), and under 90 it keeps only the elapsed time's largest unit and a bare miss (`12m · miss`), leaving the state to the colour. Clicking it opens the Quota dialog, as `/quota` does. Nothing is added to the conversation.

## Install

Each release `vX.Y.Z` publishes `@jonmast/opencode-bifrost@X.Y.Z` to GitHub Packages npm, so the Client Plugin version matches the Gateway release. GitHub Packages needs a token even for reading: create a classic personal access token with the `read:packages` scope, then point the `@jonmast` scope at GitHub Packages in `~/.npmrc` (and `~/.bunfig.toml` if you install with Bun):

```ini
# ~/.npmrc
@jonmast:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_PACKAGES_TOKEN}
```

```toml
# ~/.bunfig.toml
[install.scopes]
"@jonmast" = { url = "https://npm.pkg.github.com", token = "$GITHUB_PACKAGES_TOKEN" }
```

Export `GITHUB_PACKAGES_TOKEN` in the environment OpenCode runs in. Then add the package to `~/.config/opencode/opencode.json`, pinned to the release you deploy:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "@jonmast/opencode-bifrost@1.4.0",
      "options": {
        // Both are optional; these are the defaults.
        "gatewayURL": "https://bifrost.homelab.jonmast.com",
        "quotaURL": "https://quota.homelab.jonmast.com",
      },
    },
  ],
}
```

To run from a checkout instead, build it and use the package directory (not a file) as `package`:

```sh
bun install          # from the repo root: one Bun workspace
cd client-plugin
bun run build
```

Remove `@jonmast/opencode-cliproxyapi` from `plugins` at the same time, and change any `cliproxyapi-*` model references in agent config to `bifrost-claude/<model>` or `opencode-bifrost-go/<model>`.

## Sign in with Pocket ID

```sh
opencode auth login bifrost
```

and pick **Sign in with Pocket ID**. OpenCode opens Pocket ID in the browser. Once you approve with your passkey, Pocket ID redirects to a one-off callback server the plugin runs on `127.0.0.1` on a random port. The plugin checks the callback's `state` and exchanges the code (PKCE, S256) for a short-lived access token and a refresh token. Every authorize and token request names the Gateway's API resource (`pocketIDResource`), so each token is issued for the Gateway. OpenCode stores the tokens in its credential store, and the login screen shows the Pocket ID username. The models come in as soon as you're signed in, without a restart.

The access token lasts an hour. OpenCode refreshes it through the plugin whenever it reads the credential within 5 minutes of expiry, both when it resolves a model step and when the plugin reads it for a request. OpenCode 2.0.18 doesn't coordinate those reads, and Pocket ID rotates refresh tokens. So the plugin makes refresh single-flight: two refreshes with the same refresh token at once share one request to Pocket ID. As with a Virtual Key, the current token is read for every HTTP attempt and every discovery.

If Pocket ID refuses the refresh (the login has lapsed or the user was removed from the group), or the Gateway rejects the token with a 401, OpenCode shows a message to sign in with Pocket ID again, not a bare 401. A 401 saying `virtual key is required` is the exception: the Gateway's pocket-id Plugin is off, signing in again can't fix that, so the message says so and suggests asking the Gateway's operator or using a Virtual Key. Discovery logs the same messages. A Virtual Key's 401 is left as it is.

The Gateway names the Virtual Key it keeps for a Pocket ID login after the user, the client and this machine. The plugin sends the machine as `x-bifrost-machine` on every HTTP attempt and every discovery, whatever the credential: the hostname without its domain, lowercased, with anything but letters, digits and `-` turned into `-`. Set `machine` when the hostname isn't stable (a container's changes on every start), or to give several machines one name and so one Virtual Key.

The plugin signs in as OpenCode's Pocket ID client, `a4af4108-1656-4643-8233-5d4097c2df62`. Set `pocketIDClientID` only to sign in as another client.

On SSH, where there's no browser to open, pick **Device code** in the sign-in form. OpenCode shows a code and Pocket ID's verification URL; enter the code on any phone or laptop, and the plugin polls Pocket ID until you approve, honouring the interval Pocket ID asks for and backing off when it says `slow_down`. A poll that fails on the network or with a 5xx is retried at the same interval. A denied or expired code ends the login with an error. OpenCode gives plugins no way to cancel the login, so closing the form leaves the plugin polling until the code expires. The tokens are the same as a browser login's: the same `resource`, with the same refresh and headers.

## Store the Virtual Key

Create a Virtual Key for the client in the Gateway dashboard, then:

```sh
opencode auth login bifrost
```

and paste the key. OpenCode stores it in its own credential store. The providers appear once a key is stored: a first key entered while OpenCode is running brings them in on the next revalidation, or at restart. After that the plugin reads the stored key for every HTTP attempt and every discovery, so a key replaced with `opencode auth login` is used from the next request on, without a restart.

## Options

| Option | Default | Meaning |
|---|---|---|
| `gatewayURL` | `https://bifrost.homelab.jonmast.com` | Gateway base URL |
| `quotaURL` | `https://quota.homelab.jonmast.com` | Quota Service base URL |
| `pocketIDIssuer` | `https://id.jonmast.com` | Pocket ID's issuer URL, from which its OIDC discovery document is fetched |
| `pocketIDClientID` | `a4af4108-1656-4643-8233-5d4097c2df62` | Client ID of OpenCode's Pocket ID client |
| `pocketIDResource` | `https://bifrost.homelab.jonmast.com` | The Gateway's API resource in Pocket ID, sent as `resource` |
| `machine` | the hostname, without its domain | This machine's name for the Gateway, sent as `x-bifrost-machine`, cleaned up the same way (dots become `-`). A name with no letters or digits sends no header, rather than the hostname |
| `advisor` | `false` | Whether a Session with no `/advisor` choice of its own uses the advisor |
| `advisorModel` | `claude-opus-5-5` | The model that advises Claude, as Meridian names it |
| `quotaPollMs` | `60000` | How often the TUI checks verdicts for the change toast; `0` turns it off |
| `quotaTimeoutMs` | `10000` | Timeout for each Quota Service request (`0` means the default) |
| `modelMetadataURL` | `https://models.dev/api.json` | models.dev-compatible metadata; `false` skips it |
| `refreshMs` | `300000` | Background revalidation interval, ±10%; `0` turns polling off. OpenCode loads one copy of the plugin per Location; a copy skips a discovery another made within 80% of it with the same credential |
| `coldWaitMs` | `3000` | How long a start with no cache waits for the first discovery |
| `startupJitterMs` | `10000` | Longest random wait before a start with a cached catalog revalidates it, so copies starting together share one discovery |
| `discoveryTimeoutMs` | `10000` | Timeout for each discovery request (`0` means the default) |

Discovery failures are logged to stderr once when they start and once when they recover.

## Without the Client Plugin

The Gateway also works with stock OpenCode providers and hand-written model lists: an `@ai-sdk/anthropic` provider with `baseURL` `<gateway>/anthropic_passthrough/v1`, and an `@ai-sdk/openai-compatible` provider with an ID starting with `opencode` and `baseURL` `<gateway>/v1`, both keyed with the Virtual Key. You lose live discovery and the session header on Claude requests.

## Develop

Discovery, the reasoning variants, the Pocket ID login and the Quota Service client live in `client-shared/`, shared with the Pi extension; the build bundles them. Install from the repo root, which holds the Bun workspace and its lockfile:

```sh
bun install
cd client-plugin
bun run typecheck
bun test ./src
```

The build (`scripts/build.ts`) compiles the TUI half's JSX with OpenTUI's Solid transform and leaves Solid, OpenTUI and `@opencode/plugin` external: OpenCode supplies its own at load time, so the widget runs on the host's Solid runtime. `bunfig.toml` preloads the same transform for the tests, and the widget's test renders it in OpenTUI's test renderer.

The tests start the Client Plugin against a stub Gateway, a stub models.dev and a stub Pocket ID over HTTP, and send real SDK requests built from the providers it registers. The Pocket ID tests drive the registered `oauth` method's `authorize` and `refresh` as OpenCode would, with the stub standing in for the browser. `scripts/check.sh client-plugin`, from the repo root, runs the same steps CI does (with a frozen lockfile).
