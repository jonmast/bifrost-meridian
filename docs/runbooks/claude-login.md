# Runbook: sign in the Claude Login

Sextant reads Claude Quota with the Claude Login, which it holds in its database and renews itself ([ADR 0009](../adr/0009-sextant-holds-the-claude-login-for-quota.md)). Meridian's inference uses a separate setup-token ([rotation runbook](meridian-token-rotation.md)), so neither affects the other.

The Login's refresh token expires on a fixed date that renewing doesn't move, so sign in again every few weeks. When to sign in:

- When `/v1/quota`'s `claude` carries a `warning`. It starts three days before the expiry, and the OpenCode Client Plugin and the Pi extension announce it once.
- When `claude`'s `last_error` says there is no Claude Login, or that renewing it failed.
- After Sextant's database is recreated.

**Never** copy a Claude login from a workstation or from Meridian's PVC, and never put it in a Secret. Every renewal rotates the refresh token, so two copies invalidate each other.

1. **Open the page:** <https://quota.homelab.jonmast.com/claude/login>, behind the usual forward-auth sign-in. It shows the current Login's account, expiry and last Quota poll.

2. **Sign in:** click **Start sign-in**, open Claude's sign-in page from the link, and sign in with the Claude account Meridian's setup-token belongs to. Claude shows a code. Paste it into the page and click **Finish sign-in**. The new Login replaces the old one, and Sextant polls Claude Quota at once. The page should report "Signed in. Claude Quota polled." with a new expiry.

3. **Verify** if you like: `claude` has `5h` and `7d` with numbers, `last_error: null` and no `warning`.

   ```sh
   curl -s https://quota.homelab.jonmast.com/v1/quota | jq .upstreams.claude
   ```

If the page says the sign-in is unknown or expired, start again. A started sign-in lasts 15 minutes and is held in memory, so a Sextant restart in between also loses it.

**One-time cleanup after the first sign-in:** Meridian no longer reads the login ADR 0004 put on its PVC. Delete it, so nothing keeps renewing an unused Login:

```sh
kubectl -n bifrost exec deploy/meridian -c app -- rm /home/claude/.claude/.credentials.json
```

Use the release namespace in place of `bifrost` if it differs.
