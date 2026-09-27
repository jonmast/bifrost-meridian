# Runbook: create the first Virtual Keys

Every inference request needs a Virtual Key (`client.enforce_auth_on_inference: true`). Keys are made in the dashboard, not in the chart: no `governance.virtual_keys` section is rendered, so under `source_of_truth: "config.json"` dashboard-made keys live only in the Gateway's Postgres database and survive restarts and rollouts. There is no deploy step.

Create **one key per client**, so logs and usage can be filtered by client. Start with `opencode`.

1. Open `https://bifrost.homelab.jonmast.com/` and sign in through forward-auth SSO.
2. Go to **Governance → Virtual Keys** and create a key:
   - **Name:** the client, e.g. `opencode`.
   - **Providers:** allow all (`allow_all_providers: true`).
   - **No budget, no rate limit.** Quota is tracked by the Quota Service, not Gateway governance.
3. Copy the `sk-bf-…` value and give it to the client:
   - OpenCode: `opencode auth login`, choose the Gateway provider, paste the key.
   - Anything else: send it as `x-api-key: <key>`, `Authorization: Bearer <key>` or `x-bf-vk: <key>`.
4. Check it works from the LAN:

   ```sh
   curl -s -o /dev/null -w '%{http_code}\n' https://bifrost.homelab.jonmast.com/v1/models            # 401
   curl -s -o /dev/null -w '%{http_code}\n' -H "x-api-key: $KEY" https://bifrost.homelab.jonmast.com/v1/models  # 200
   ```

The Gateway never forwards the `sk-bf-…` value to an Upstream; it sends the provider's own key instead.

**Recovery:** keys exist only in the database, so they come back with a CNPG restore of the `bifrost` database. If the database is lost without a backup, create new keys and hand them out again.
