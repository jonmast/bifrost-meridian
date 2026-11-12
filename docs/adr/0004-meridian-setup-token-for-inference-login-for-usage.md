# Meridian holds a setup-token for inference and a separate login for usage

Superseded for usage by [ADR 0009](0009-sextant-holds-the-claude-login-for-quota.md): Sextant now holds the login and reads usage from Anthropic. The setup-token for inference stands.

Meridian keeps its one `claude setup-token` profile for inference, unchanged (`MERIDIAN_PROFILES` from the `meridian-claude-token` Secret). For Claude Quota it also holds a dedicated `claude auth login`, done inside the pod on the same Claude account, at Meridian's default Claude config dir: `/home/claude/.claude/.credentials.json` on the `meridian` PVC. That login is used only for usage reads.

A setup-token can't read usage. It only carries the inference scope, so Anthropic's `/api/oauth/usage` rejects it (403 `oauth_scope_insufficient`), and Meridian's `GET /v1/usage/quota` reads its token only from a credentials file anyway. Without one it reports `no_token` and Claude Quota never gets 5h/7d utilization.

This relies on Meridian 1.77.1 behavior that isn't documented:

- For an oauth-token profile with no `claudeConfigDir`, the quota routes read `claudeAiOauth.accessToken` from the default `~/.claude/.credentials.json`.
- Setup-token inference runs the CLI on `CLAUDE_CODE_OAUTH_TOKEN` in a separate config dir that Meridian pins, so it never touches that file.
- Meridian's background refresher refreshes that file before expiry, refreshes on a usage 401, and writes rotated refresh tokens back. On the PVC that survives restarts.

## Considered Options

- **Switching inference to a `claude-max` profile on the login:** rejected. The SDK subprocess would also rewrite the credentials file, with no lock, and whichever process rotates the refresh token first invalidates the other's copy.
- **Accepting SDK rate-limit events only:** rejected. They report utilization only near thresholds and never `7d`, too weak to project.
- **Another utilization source that works with setup-token scopes:** none exists. Meridian can't see `anthropic-ratelimit-*` headers.

## Consequences

- The login must be done inside the pod. A copy of a workstation `.credentials.json` shares its refresh token, and the two copies invalidate each other.
- It lives only on the PVC, never in a Secret: a Secret copy goes stale after the first rotation.
- A reinstall that deletes the PVC, or an invalidated refresh token, means logging in again (now [Sign in the Claude Login](../runbooks/claude-login.md)).
- Check usage after every Meridian upgrade, since the behavior above isn't documented. A lapse shows up as Quota Service `last_error` for `claude`, never as an inference outage.

See [Claude Quota unavailable: Meridian's setup-token can't read OAuth usage](https://github.com/jonmast/bifrost-meridian/issues/71).
