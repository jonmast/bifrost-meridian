# Runbook: seed Quota projections from CPA (`import-cpa`)

Run once from the workstation after the first Quota Service deploy. It reads the successful requests in CPA Manager Plus's usage history (`usage_events`) and writes a weekday/weekend × hour shape per Upstream (`claude`, `opencode-go`) into the Quota Service's `profile_seed` table; projections blend it with native history and report `seeded: true` until 21 native distinct days accumulate. Re-running is harmless: each run replaces that Upstream's seed rows.

The source is CPA Manager Plus (`cpamp`), not CPA's own database: CPA keeps its DB on the container filesystem, so a restart wipes its history, while `cpamp` keeps `/data/usage.sqlite` on a PVC.

1. **Copy `cpamp`'s SQLite DB out of its pod.** It is large (hundreds of MB) and `kubectl cp` tends to time out partway, so stream it and resume from the byte offset until the size matches. Copy the `-wal` file too:

   ```sh
   SIZE=$(kubectl -n cpamp exec deploy/cpamp -- stat -c %s /data/usage.sqlite)
   touch usage.sqlite
   while [ "$(stat -c %s usage.sqlite)" -lt "$SIZE" ]; do
     kubectl -n cpamp exec deploy/cpamp -- tail -c +$(($(stat -c %s usage.sqlite) + 1)) /data/usage.sqlite >> usage.sqlite
   done
   kubectl -n cpamp exec deploy/cpamp -- cat /data/usage.sqlite-wal > usage.sqlite-wal
   ```

   `cpamp` is live, so the file can grow while you copy. Take the size once, as above, and let the WAL carry anything newer.

2. **Port-forward CNPG** and build the DSN from `quota-postgres-credentials`:

   ```sh
   kubectl -n db port-forward svc/postgres-rw 5432:5432 &
   USER=$(kubectl -n bifrost get secret quota-postgres-credentials -o jsonpath='{.data.username}' | base64 -d)
   PASS=$(kubectl -n bifrost get secret quota-postgres-credentials -o jsonpath='{.data.password}' | base64 -d)
   DSN="postgres://$USER:$PASS@localhost:5432/quota?sslmode=disable"
   ```

   Adjust the key and database names if `k8s-conf`'s postgres-init uses different ones.

3. **Run the import** (from `quota-service/`, or with the released image). Pass the time zone the Quota Service runs in (its `TZ`, `America/New_York`): day type and hour are bucketed in it.

   ```sh
   GOWORK=off go run ./cmd/quota-service import-cpa --sqlite ./usage.sqlite --dsn "$DSN" --tz America/New_York
   # or
   podman run --rm --network host -v "$PWD:/data:Z" ghcr.io/jonmast/quota-service:X.Y.Z import-cpa --sqlite /data/usage.sqlite --dsn "$DSN" --tz America/New_York
   ```

   It applies the Quota Service's embedded migrations first (the same ones the service runs at startup), then prints each imported shape (fraction of the day type's usage per hour). A request weighs its uncached input, output and reasoning tokens (cache reads and writes don't count); failed requests are left out. `opencode-go` also counts the older `openai-compatible-opencode go` provider. Upstreams with fewer than 20 requests are skipped and stay `uniform`; other providers are ignored. Native distinct days are counted per window, so an Upstream's windows fade out of the seed independently.

4. **Check** `GET https://quota.homelab.jonmast.com/v1/quota`: projected windows show `"seeded": true`, with confidence at most `medium`.

5. Stop the port-forward and delete the local copies (`usage.sqlite*`).
