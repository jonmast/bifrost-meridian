# Runbook: log Meridian in for Claude usage

Meridian holds two Claude credentials ([ADR 0004](../adr/0004-meridian-setup-token-for-inference-login-for-usage.md)): the setup-token it uses for inference ([rotation runbook](meridian-token-rotation.md)), and a `claude auth login` it uses only to read usage for Claude Quota. The login lives at `/home/claude/.claude/.credentials.json` on the `meridian` PVC, and Meridian keeps it refreshed.

Log in again after a reinstall that deletes the PVC, or when the Quota Service reports a Meridian auth or `no_token` problem in `claude`'s `last_error`.

**Never** copy `~/.claude/.credentials.json` from a workstation, and never put the login in a Secret. A shared or stale refresh token gets invalidated as soon as either copy rotates it.

1. **Prerequisite:** sign in with the same Claude account the setup-token belongs to.

2. **Log in inside the pod.** The image is Alpine, so use the musl build of the CLI (`node_modules/.bin/claude` points at the glibc build and fails with "no such file or directory"):

   ```sh
   kubectl -n bifrost exec -it deploy/meridian -c app -- \
     /app/node_modules/@anthropic-ai/claude-code-linux-x64-musl/claude auth login --claudeai
   ```

   Open the URL it prints, sign in, and paste the code back. It writes `/home/claude/.claude/.credentials.json`. No restart is needed.

3. **Verify Meridian reads usage.** The profile should show `five_hour` and `seven_day` windows with `utilization` and `"error":null`, not `no_token`. Use `127.0.0.1`: Meridian listens on IPv4 only, and `localhost` resolves to `::1` in the pod.

   ```sh
   kubectl -n bifrost exec deploy/meridian -c app -- sh -c \
     'wget -qO- --header "x-api-key: $MERIDIAN_API_KEY" http://127.0.0.1:3456/v1/usage/quota/all'
   ```

4. **Verify the Quota Service** after its next poll: `claude` has `5h` and `7d` with numbers and `last_error: null`.

   ```sh
   curl -s https://quota.homelab.jonmast.com/v1/quota
   ```

**After every Meridian image bump**, run steps 3 and 4. This setup relies on undocumented Meridian behavior, and the CLI path in step 2 can move with the bundled Claude Code.

Use the release namespace in place of `bifrost` if it differs.
