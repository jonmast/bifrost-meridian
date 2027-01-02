# Runbook: rotate Blood Meridian's Claude setup-token

Blood Meridian holds one Claude credential for inference, as Meridian did before it ([ADR 0004](../adr/0004-meridian-setup-token-for-inference-login-for-usage.md)): a long-lived token from `claude setup-token`, held in the `meridian-claude-token` Secret (key `token`) and fed to Blood Meridian as its one `MERIDIAN_PROFILES` setup-token profile. Rotate it before it expires, or when Blood Meridian starts returning auth errors. Claude Quota uses a separate Claude Login that Sextant holds ([ADR 0009](../adr/0009-sextant-holds-the-claude-login-for-quota.md), [runbook](claude-login.md)). Rotating the setup-token doesn't affect it.

1. **Mint a new token on the workstation:**

   ```sh
   claude setup-token
   ```

   It prints a token starting `sk-ant-oat01-`, about 108 characters long. **The token wraps across two lines.** Copy all of it, both lines, and remove the line break and any other whitespace. If you copy only the first line you get about 57 characters, which Anthropic rejects.

2. **Check the token before saving it.** Run the first line, paste the whole token (it isn't echoed), press Enter, then Ctrl-D. This prints the prefix check and the length, not the token:

   ```sh
   stty -echo; TOKEN=$(tr -d '[:space:]'); stty echo
   case $TOKEN in sk-ant-oat01-*) echo "prefix ok" ;; *) echo "BAD PREFIX" ;; esac; echo "length ${#TOKEN}"
   ```

   Go on only if it prints `prefix ok` and a length of 90 or more (expect about 108). A length around 57 means you copied only one line: copy it again.

3. **Update the SOPS Secret in `k8s-conf` and commit.** In the same shell as step 2, `sops set` writes the cleaned `$TOKEN`, so you don't paste the wrapped token again:

   ```sh
   [ -n "$TOKEN" ] && sops set <path-to>/meridian-claude-token.sops.yaml '["stringData"]["token"]' "\"$TOKEN\""
   unset TOKEN
   git commit -am "meridian: rotate Claude setup-token" && git push
   ```

   If the file holds `data.token` rather than `stringData.token`, or you edit it with `sops <path-to>/meridian-claude-token.sops.yaml` instead, put the token in on one line with no whitespace (base64 for `data.token`), keep only one of the two keys, and `unset TOKEN` afterwards.

4. **Let Flux reconcile** the Secret (or force it with `flux reconcile kustomization <name> --with-source`). Check the new value landed and has the right shape, again without printing it:

   ```sh
   kubectl -n bifrost get secret meridian-claude-token -o jsonpath='{.metadata.resourceVersion}'; echo
   kubectl -n bifrost get secret meridian-claude-token -o jsonpath='{.data.token}' | base64 -d | \
     sh -c 'T=$(cat); case $T in sk-ant-oat01-*) echo "prefix ok" ;; *) echo "BAD PREFIX" ;; esac; echo "length ${#T}"'
   ```

5. **Restart Blood Meridian.** Reloader is not installed, so env vars built from the Secret only change when the pod restarts:

   ```sh
   kubectl -n bifrost rollout restart deploy/blood-meridian
   kubectl -n bifrost rollout status deploy/blood-meridian
   ```

   The Deployment uses `Recreate`, so Blood Meridian is unavailable while the pod swaps, and each Session replays or forks from disk once afterwards. Transcripts survive: they live on the `blood-meridian` PVC.

6. **Verify a Claude request succeeds through Blood Meridian.** `/health` is not enough: it doesn't check the token at all. Send a real request. The image has neither `node` nor `curl`, so port-forward to it and send the request from the workstation. The API key goes into a shell variable, never onto the screen:

   ```sh
   kubectl -n bifrost port-forward deploy/blood-meridian 3456:3456 >/dev/null & PF=$!; sleep 2
   KEY=$(kubectl -n bifrost get secret meridian-api-key -o jsonpath='{.data.api-key}' | base64 -d)
   curl -sS -w '\n%{http_code}\n' http://127.0.0.1:3456/v1/messages \
     -H "x-api-key: $KEY" -H 'content-type: application/json' -H 'anthropic-version: 2023-06-01' \
     -H 'x-session-id: token-check' \
     -d '{"model":"sonnet","max_tokens":16,"messages":[{"role":"user","content":"Say ok"}]}'
   unset KEY; kill $PF
   ```

   Blood Meridian refuses a request without a session id, hence `x-session-id`.

   It should print Claude's reply followed by `200`. A `401` with `authentication_error` (here, or on every Claude request afterwards) most likely means the saved token is truncated: check its length as in step 4, then go back to step 1 and copy both lines.

Use the release namespace in place of `bifrost` if it differs.
