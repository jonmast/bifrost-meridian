# Meridian credential lifecycle in Kubernetes

Research for [#3](https://github.com/jonmast/bifrost-meridian/issues/3), part of map [#1](https://github.com/jonmast/bifrost-meridian/issues/1).
Facts and trade-offs only. The credential decision belongs to the downstream grilling ticket.

Sources: Meridian at commit [`c47f267`](https://github.com/rynfar/meridian/tree/c47f267b9cbadf97e98bcf88c622031409c90d60) (2026-09-24), and the Claude Code docs as published on 2026-09-24.
Short names used below:

- `tokenRefresh.ts`: [src/proxy/tokenRefresh.ts](https://github.com/rynfar/meridian/blob/c47f267b9cbadf97e98bcf88c622031409c90d60/src/proxy/tokenRefresh.ts)
- `profiles.ts`: [src/proxy/profiles.ts](https://github.com/rynfar/meridian/blob/c47f267b9cbadf97e98bcf88c622031409c90d60/src/proxy/profiles.ts)
- `server.ts`: [src/proxy/server.ts](https://github.com/rynfar/meridian/blob/c47f267b9cbadf97e98bcf88c622031409c90d60/src/proxy/server.ts)
- `deployment.md`: [docs/deployment.md](https://github.com/rynfar/meridian/blob/c47f267b9cbadf97e98bcf88c622031409c90d60/docs/deployment.md)
- `profiles.md`: [docs/profiles.md](https://github.com/rynfar/meridian/blob/c47f267b9cbadf97e98bcf88c622031409c90d60/docs/profiles.md)
- `configuration.md`: [docs/configuration.md](https://github.com/rynfar/meridian/blob/c47f267b9cbadf97e98bcf88c622031409c90d60/docs/configuration.md)
- CC auth docs: <https://code.claude.com/docs/en/authentication>

## TL;DR

- Meridian can use two kinds of Claude subscription credential:
  1. **Browser-login credentials** (`claude login`, or `meridian profile add|login [--headless]`). These are stored in `<CLAUDE_CONFIG_DIR>/.credentials.json`. The access token lasts about 8 hours. Meridian refreshes it itself and **rewrites the file** each time. Anthropic **rotates the refresh token** on each refresh, and Meridian says the login dies after about 30 days, after which an interactive login is needed. These credentials need a **writable, persistent** volume, so a read-only Secret mount cannot hold them.
  2. **`claude setup-token` tokens** (`sk-ant-oat01-…`). Each is a static **one-year** token passed as `CLAUDE_CODE_OAUTH_TOKEN`. There is no refresh token and nothing is written back. Meridian never tries to refresh them. **This kind fits an `existingSecret` / SOPS Secret.** Rotation is manual: rerun `setup-token` before the year is up.
- **The web UI has no Claude login flow.** Its Profiles page only shows CLI commands to copy. The only HTTP OAuth flow is `/design-login`, which gets a separate *design-scoped* token and stores it in `~/.config/meridian/design-token.json`.
- **What to persist:** `.cache/meridian` holds session mappings and `.config/meridian` holds settings, profiles and per-profile SDK state. Whichever Claude config dir the active profile uses also holds SDK transcripts, and for browser logins it holds the credentials too. Upstream says to persist all three and to pin `MERIDIAN_HOST_ID`.

## 1. `claude setup-token` tokens

- `claude setup-token` generates a **one-year OAuth token**. It runs the browser authorization flow, prints the token, and **does not save it anywhere**. You set it as `CLAUDE_CODE_OAUTH_TOKEN`. It needs a Pro, Max, Team or Enterprise plan. It **can only make model requests**, so it cannot start Remote Control sessions or fetch claude.ai connectors (CC auth docs, "Generate a long-lived token").
- Precedence: `CLAUDE_CODE_OAUTH_TOKEN` (#5) ranks above stored `/login` credentials (#6) (CC auth docs, "Authentication precedence"). The [env-vars reference](https://code.claude.com/docs/en/env-vars) says it "takes precedence over keychain-stored credentials".
- **No refresh.** The docs describe no refresh mechanism for this token. Meridian's refresh path only covers `claude-max` profiles: `credentialStoreForProfile()` returns `undefined` for `oauth-token` profiles (`server.ts` L378–383), so the background refresh and the 45 s profile refresh loop both skip them.
- Expiry is a hard stop. Once the year is up, requests fail until someone mints a new token on a machine with a browser and updates the Secret. Neither Meridian nor Claude Code warns ahead of time for this token type. The "login expires in N days" warning and Meridian's `/health` renewal fields read `refreshTokenExpiresAt` from a credentials file (`tokenRefresh.ts`, `getAuthRenewalStatus`), and an env token has no such file.
- Known gotcha: `setup-token` has printed the token wrapped across two terminal lines. Copying only one line gives a truncated token and `401 Invalid bearer token`. A full token is about 108 characters ([anthropics/claude-code#65320](https://github.com/anthropics/claude-code/issues/65320), duplicate of #54738).

### How Meridian uses a setup-token

- You can declare it through the environment with `MERIDIAN_PROFILES='[{"id":"ci","oauthToken":"sk-ant-oat01-..."}]'` plus `MERIDIAN_DEFAULT_PROFILE=ci` (`deployment.md`, "OAuth-token profiles in Docker"). Upstream calls this "the recommended path for CI runners, ephemeral containers, and cross-host deployments" and says to inject it "via your platform's secret store".
- Or you can store it on disk with `meridian profile add ci --oauth-token` (`profiles.md`), which writes the token into `~/.config/meridian/profiles.json`.
- When `MERIDIAN_PROFILES` is set, it replaces disk discovery (`profiles.md`, "Environment variable configuration").
- At request time Meridian sets `CLAUDE_CODE_OAUTH_TOKEN` and pins `CLAUDE_CONFIG_DIR` to `~/.config/meridian/profiles/<id>` (`profiles.ts`, `buildResolvedProfile`). The pinning stops the SDK's 401 recovery from quietly falling back to `~/.claude` credentials. That directory holds **SDK state only** (sessions, transcripts, settings) and never `.credentials.json` (`profiles.md`, "How it works").
- K8s note: the token sits inside a JSON env var, so the Secret has to hold either the whole `MERIDIAN_PROFILES` value or just the token. In the second case the Deployment builds the JSON with Kubernetes `$(VAR)` env interpolation. This is a chart-shape choice.

## 2. Browser-login (refreshing) credentials

- **Storage:** on Linux, Claude Code keeps the login in `~/.claude/.credentials.json` with mode `0600`. If `CLAUDE_CONFIG_DIR` is set, the file lives under that directory instead (CC auth docs, "Credential management"). Meridian's file store reads and writes the same path, `<claudeConfigDir>/.credentials.json`. It writes the JSON compactly, because pretty-printed JSON makes Claude Code treat the user as logged out (`tokenRefresh.ts`, `buildFileStore` and `serializeCredentials`).
- **Refresh mechanics** (`tokenRefresh.ts`, `doRefresh`):
  - Meridian POSTs `grant_type=refresh_token` to `https://platform.claude.com/v1/oauth/token`.
  - It writes back `accessToken` and `refreshToken`, using the response's new refresh token if one comes back. It also writes `expiresAt`, which defaults to now + 8 h, and `refreshTokenExpiresAt` if the response includes it. It keeps every other field as is and may backfill the plan fields (`subscriptionType`, `rateLimitTier`).
  - The whole file is **rewritten on every refresh**.
- **What triggers a refresh:**
  - Boot, plus a background timer that fires about 5 minutes before `expiresAt`, even when there is no traffic. This covers the default `~/.claude` store only (`startBackgroundRefresh`, `server.ts` L9472).
  - A per-profile check every 45 s that refreshes any `claude-max` profile near expiry (`server.ts`, `PROFILE_TOKEN_REFRESH_MS`).
  - An auth keepalive every 45 s that runs `claude auth status` for each profile. Meridian's own comment says this gives the CLI subprocess a chance to rotate and rewrite the credential file too (`server.ts`, `authKeepaliveInterval` comment).
  - A check before each request (`ensureFreshToken`), a retry after a 401, and a manual `POST /auth/refresh`.
- **Rotation and single-writer hazard.** Meridian's source says refresh tokens are rotated on use: "The refresh token is rotated on every refresh". If two holders share one refresh token, whichever refreshes first invalidates the other, "and recovery is an interactive `claude login`" ([credentialsMode.ts](https://github.com/rynfar/meridian/blob/c47f267b9cbadf97e98bcf88c622031409c90d60/src/proxy/credentialsMode.ts); `configuration.md`, "Read-only credentials"). **A copy of the credentials in Git or a Secret therefore goes stale at the first refresh.** Re-seeding from it later would fail, or would break the live copy.
- **Idle invalidation:** Meridian says it saw refresh tokens that sat unused get `400 invalid_grant` (two idle NAS instances, 2026-05-03). This is why the refresh timer runs even without traffic (`tokenRefresh.ts`, `startBackgroundRefresh` doc comment). This is an observation, not documented Anthropic behaviour.
- **Login lifetime:** Meridian's comments say "The login only lasts 30 days". They also say `refreshTokenExpiresAt` is written at login and only moves forward if Anthropic returns a new value, which Anthropic "does not currently document" (`tokenRefresh.ts`, `DEFAULT_RENEWAL_WARN_DAYS` and `doRefresh`). Claude Code's docs do not give a number. They say a warning appears 3 days before the login expires, and that after expiry requests fail with `Login expired · Please run /login` (CC auth docs, "Renew an expiring login"). **Expect an interactive re-login about monthly.** In a pod you would do it with `kubectl exec … meridian profile login <id> --headless`, which prints a URL and asks you to paste a code (`profiles.md`, "Headless / SSH").
- **Volume must be writable by UID 1000.** "The image runs as UID 1000; mounted credential directories must be writable by that user for refresh" (`deployment.md`, "Docker"). Kubernetes Secret volumes are read-only, so refreshes would fail and the pod would lose auth within about 8 hours.
- **`MERIDIAN_CREDENTIALS_READONLY=1`** makes Meridian never refresh and just re-read the file from disk. It exists for a *second* instance that follows a primary, which does the refreshing. It is not a way to run on a read-only Secret alone (`configuration.md`, "Read-only credentials").

## 3. Web UI login?

- **There is no Claude account login in the web UI.** The only HTTP routes are those in `server.ts` (`/`, `/profiles`, `/profiles/list`, `/profiles/active`, `/profiles/rename`, `/profiles/events`, `/profiles/health`, `/auth/refresh`, `/settings…`, `/design-login`, `/v1/…`, `/health`, and so on). None of them creates or re-authenticates a profile. The Profiles page ([src/telemetry/profilePage.ts](https://github.com/rynfar/meridian/blob/c47f267b9cbadf97e98bcf88c622031409c90d60/src/telemetry/profilePage.ts)) shows copyable `meridian profile add` and `meridian profile login <id>` commands. The home page flags a broken account as "needs login" and tells you to run `meridian profile login` ([src/telemetry/landing.ts](https://github.com/rynfar/meridian/blob/c47f267b9cbadf97e98bcf88c622031409c90d60/src/telemetry/landing.ts)). The UI can switch the active profile and rename profiles, and it writes the result to `settings.json` / `profiles.json`.
- **Logins happen in the CLI** ([src/proxy/profileCli.ts](https://github.com/rynfar/meridian/blob/c47f267b9cbadf97e98bcf88c622031409c90d60/src/proxy/profileCli.ts)):
  - `profile add|login` runs `claude auth login` with `CLAUDE_CONFIG_DIR=~/.config/meridian/profiles/<id>`.
  - `--headless` runs a PKCE URL-and-paste-code flow against `https://claude.com/cai/oauth/authorize` and writes the credentials into that same directory.
  - `--oauth-token` writes a setup-token into `profiles.json`.
  - In a pod, all of these need a writable, persistent `.config/meridian`.
- **`/design-login`** (GET returns an authorize URL, POST exchanges the code) gets a token with `user:design:*` scopes for Meridian's `/v1/design/*` feature. It stores the token in `~/.config/meridian/design-token.json` (mode 0600), which you can move with `MERIDIAN_DESIGN_TOKEN_PATH` ([src/proxy/design.ts](https://github.com/rynfar/meridian/blob/c47f267b9cbadf97e98bcf88c622031409c90d60/src/proxy/design.ts); `configuration.md`; [docs/agents.md](https://github.com/rynfar/meridian/blob/c47f267b9cbadf97e98bcf88c622031409c90d60/docs/agents.md)). It is a fallback and has nothing to do with inference auth.

## 4. What must persist, and what breaks without it

Upstream guidance: "Persist `/home/claude/.cache/meridian` for session mappings, and `/home/claude/.config/meridian` for settings, plugins, profiles, and optional SQLite telemetry. SDK transcript state also needs to survive: mount the default `.claude` directory or each profile's isolated config directory. Persisting Meridian's session map alone cannot preserve a missing SDK transcript." (`deployment.md`, "Persistence and host identity"). The stock `docker-compose.yml` persists only `.claude`.

| Path (in `/home/claude`) | Holds | Lost on restart ⇒ |
|---|---|---|
| `.claude/` (+ `.claude.json`, which the entrypoint symlinks into it, see [bin/docker-entrypoint.sh](https://github.com/rynfar/meridian/blob/c47f267b9cbadf97e98bcf88c622031409c90d60/bin/docker-entrypoint.sh)) | Default-profile `.credentials.json` for browser logins; SDK transcripts for the default config dir; CLI onboarding state | Browser login: **auth gone**, and re-seeding the original file fails if the refresh token has rotated since. You need an interactive re-login. Transcripts for default-dir sessions are gone. With a setup-token profile it only holds onboarding state, because that profile's SDK state lives under `.config/meridian`. |
| `.config/meridian/` (`MERIDIAN_CONFIG_DIR`) | `settings.json` (active profile, routing, priority order, UI edits); `profiles.json` (including setup-tokens added with `--oauth-token`); `profiles/<id>/` (per-profile `CLAUDE_CONFIG_DIR`: browser-login credentials **or** setup-token SDK state and transcripts); plugins; `sdk-features.json`; `model-pricing.json`; `telemetry.db`; `design-token.json`; `opencode-turn.key` | Settings changed in the UI go back to defaults. Profiles on disk and any browser-login profile credentials are gone. **Transcripts for setup-token profiles are lost**, so session resume breaks. The design token is lost. If profiles and settings come from env (`MERIDIAN_PROFILES`, `MERIDIAN_ROUTING`, …), only the SDK state, telemetry and UI edits are actually lost. |
| `.cache/meridian/` (`MERIDIAN_SESSION_DIR`) | Session store (client session key → SDK session mapping, locks), `update-check.json` | Session mappings are lost. Clients' existing conversations can no longer resume their SDK sessions, and each one starts fresh (prompt-cache continuity breaks). Auth is not affected. |

Related:
- **Pin `MERIDIAN_HOST_ID`.** Otherwise, after a restart, a stale session-store lock left by a killed process can make every request fail with `timed out waiting for lock` (`configuration.md`, "Known limitations"). The image generates a `/etc/machine-id` at build time, and Meridian refuses to start without one (same section; [Dockerfile](https://github.com/rynfar/meridian/blob/c47f267b9cbadf97e98bcf88c622031409c90d60/Dockerfile)).
- **Doc inconsistency:** `configuration.md` says in two places that `MERIDIAN_CONFIG_DIR` "relocates `settings.json` only". Its own table and the code both say it moves everything: `profiles.ts` uses `configPath()` → `MERIDIAN_CONFIG_DIR || ~/.config/meridian` ([src/configDir.ts](https://github.com/rynfar/meridian/blob/c47f267b9cbadf97e98bcf88c622031409c90d60/src/configDir.ts)). Trust the code.

## 5. Implications for "can a SOPS Secret hold the credential?" (trade-offs, no decision)

| | setup-token in Secret (`MERIDIAN_PROFILES` / `oauthToken`) | Browser login on a PVC |
|---|---|---|
| Fits `existingSecret`, charts create no secrets | Yes | No. The credential is mutable state on a PVC. At most a Secret could seed it once. |
| Refresh / write-back | None needed | Every ~8 h, into the PVC |
| Human action | Rerun `setup-token` and update the SOPS Secret about once a **year** | Interactive `kubectl exec … --headless` re-login about every **30 days** (Meridian's figure), plus after any refresh-chain break (idle invalidation, a second holder, a lost PVC) |
| Expiry warning | None built in; track the date yourself | Claude Code / Meridian `/health` `renewalRequiredSoon` 3 days ahead |
| Capability limits | Model requests only (no Remote Control or claude.ai connectors); Meridian's plan detection has no credentials file to read | Full login; plan fields recorded |
| Persistence still needed | `.config/meridian` (SDK transcripts under `profiles/<id>`) + `.cache/meridian` for session resume. Losing them costs only session continuity, not auth. | All three; losing the credential dir costs auth |
| Single-writer rule | N/A (static token) | Only one pod may hold the refresh token. Fits the single-replica, out-of-scope-HA stance. |

Open questions this research could not settle from primary sources:
- Anthropic does not document the browser-login (refresh-token) lifetime. The 30 days comes from Meridian's code comments.
- Anthropic does not say whether a setup-token can be revoked early, other than implicitly through account and security settings. Nothing in the docs sets an early-expiry trigger.
