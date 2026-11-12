# Sextant holds the Claude Login and reads Claude Quota from Anthropic

Supersedes [ADR 0004](0004-meridian-setup-token-for-inference-login-for-usage.md) for usage. Meridian keeps its `claude setup-token` for inference, unchanged. Sextant now holds the **Claude Login**, a full Claude OAuth sign-in on the same account, in its Postgres (`claude_login`, one row). It reads Claude **Quota** from Anthropic's `GET /api/oauth/usage` with that Login, not from Meridian's `/v1/usage/quota`. It renews the access token itself before expiry and on a 401, and stores each rotated refresh token. It is the Login's only holder. Sign-in happens on Sextant's `/claude/login` page, behind forward auth, through Anthropic's manual-code flow: open Claude's page, sign in, paste the code back.

ADR 0004 depended on undocumented Meridian behavior, and that behavior broke twice in ten days:

- On Oct 31 the Login on Meridian's PVC reached the end of its refresh token's life. Nothing warned beforehand.
- Meridian 1.88 began reading usage only for `claude-max` profiles. A setup-token profile gets nothing, so Claude Quota went stale on the 1.89.0 upgrade.

The Login's refresh token has a fixed expiry that renewing never moves, so the Login has to be signed in again every few weeks whoever holds it. Sextant warns before that date: `/v1/quota`'s `claude` Upstream carries `warning` from three days before (`CLAUDE_LOGIN_WARN`) and `login_expires_at`. The Client Plugins show the warning and announce it once.

## Considered Options

- **Patch Meridian's image to restore the usage read for setup-token profiles:** rejected. It is one more patch on code we don't own that a Meridian bump can break, and it still needs the Login on Meridian's PVC.
- **Pin Meridian to 1.87.0:** a stopgap only. It gives up later fixes and keeps ADR 0004's fragility.
- **One OAuth Login for both inference and usage (a `claude-max` profile):** rejected. Inference would then stop whenever the Login expires, which it does every few weeks by design. Meridian and the Claude Code CLI it spawns would also both renew the same file, and only Meridian's own process deduplicates renewals (checked in 1.89.0). Losing inference is far worse than losing Quota.

## Consequences

- Sextant depends on Claude Code's OAuth client ID and the usage, profile and token endpoints, all undocumented. These are the same ones Meridian and the CLI use, and they move less often than Meridian's routing. The User-Agent names the Claude Code version in `claude.go`.
- Each renewal locks the `claude_login` row until the rotated tokens are stored. So two Sextants during a rollout renew once between them: the second waits and uses the renewed token, and never spends the old refresh token again.
- The Login lives only in Sextant's database, unencrypted, like Meridian's file before it. Never copy it elsewhere: two holders invalidate each other.
- An expired or revoked Login shows up as `claude`'s `last_error` naming the sign-in page, never as an inference outage.
- Meridian's own Login at `/home/claude/.claude/.credentials.json` is no longer read. Delete it after the first sign-in on Sextant.
- Sextant needs egress to `api.anthropic.com` and `platform.claude.com`.
