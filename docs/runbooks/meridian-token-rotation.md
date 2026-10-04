# Runbook: rotate Meridian's Claude setup-token

Meridian holds two Claude credentials ([ADR 0004](../adr/0004-meridian-setup-token-for-inference-login-for-usage.md)). This runbook covers the inference one: a long-lived token from `claude setup-token`, held in the `meridian-claude-token` Secret (key `token`) and fed to Meridian as its one `MERIDIAN_PROFILES` setup-token profile. Rotate it before it expires, or when Meridian starts returning auth errors. The other is a `claude auth login` on the `meridian` PVC, used only for Claude usage; see [Log Meridian in for Claude usage](meridian-usage-login.md). Rotating the setup-token doesn't affect it.

1. **Mint a new token on the workstation:**

   ```sh
   claude setup-token
   ```

   It prints a token starting `sk-ant-oat01-`.

2. **Update the SOPS Secret in `k8s-conf` and commit:**

   ```sh
   sops <path-to>/meridian-claude-token.sops.yaml   # set stringData.token (or data.token, base64) to the new token
   git commit -am "meridian: rotate Claude setup-token" && git push
   ```

3. **Let Flux reconcile** the Secret (or force it with `flux reconcile kustomization <name> --with-source`). Check the new value landed:

   ```sh
   kubectl -n bifrost get secret meridian-claude-token -o jsonpath='{.metadata.resourceVersion}'
   ```

4. **Restart Meridian.** Reloader is not installed, so env vars built from the Secret only change when the pod restarts:

   ```sh
   kubectl -n bifrost rollout restart deploy/meridian
   kubectl -n bifrost rollout status deploy/meridian
   ```

   The Deployment uses `Recreate`, so Meridian is briefly unavailable while the pod swaps. Sessions survive: they live on the `meridian` PVC.

Use the release namespace in place of `bifrost` if it differs.
