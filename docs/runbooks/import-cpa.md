# Runbook: seed Quota projections from CPA (`import-cpa`)

Run once from the workstation after the first Quota Service deploy, while CPA still has its usage history. It writes a weekday/weekend × hour shape per Upstream (`claude`, `opencode-go`) into the Quota Service's `profile_seed` table; projections blend it with native history and report `seeded: true` until 21 native distinct days accumulate. Re-running is harmless: each run replaces that Upstream's seed rows.

1. **Copy CPA's SQLite DB out of the `cliproxyapi` pod.** Use the path from CPA's plugin config (`database-path`, e.g. `/var/lib/cliproxyapi/cpa-quota-api-extension.db`). The DB runs in WAL mode, so copy the `-wal` file too when it exists (skip it if `kubectl cp` reports it missing):

   ```sh
   POD=$(kubectl -n <cpa-namespace> get pod -l app.kubernetes.io/name=cliproxyapi -o name | head -1 | cut -d/ -f2)
   DB=/var/lib/cliproxyapi/cpa-quota-api-extension.db
   kubectl -n <cpa-namespace> cp "$POD:$DB" ./cpa.db
   kubectl -n <cpa-namespace> cp "$POD:$DB-wal" ./cpa.db-wal
   ```

2. **Port-forward CNPG** and build the DSN from `quota-postgres-credentials`:

   ```sh
   kubectl -n db port-forward svc/postgres-rw 5432:5432 &
   USER=$(kubectl -n bifrost get secret quota-postgres-credentials -o jsonpath='{.data.username}' | base64 -d)
   PASS=$(kubectl -n bifrost get secret quota-postgres-credentials -o jsonpath='{.data.password}' | base64 -d)
   DSN="postgres://$USER:$PASS@localhost:5432/quota?sslmode=disable"
   ```

   Adjust the key and database names if `k8s-conf`'s postgres-init uses different ones.

3. **Run the import** (from `quota-service/`, or with the released image):

   ```sh
   GOWORK=off go run ./cmd/quota-service import-cpa --sqlite ./cpa.db --dsn "$DSN"
   # or
   podman run --rm --network host -v "$PWD:/data:Z" ghcr.io/jonmast/quota-service:X.Y.Z import-cpa --sqlite /data/cpa.db --dsn "$DSN"
   ```

   It applies the Quota Service's embedded migrations first (the same ones the service runs at startup), then prints each imported shape (fraction of the day type's usage per hour). Providers with fewer than 20 CPA records are skipped and stay `uniform`; providers other than `claude` and `opencode-go` are ignored. Native distinct days are counted per window, so an Upstream's windows fade out of the seed independently.

4. **Check** `GET https://quota.homelab.jonmast.com/v1/quota`: projected windows show `"seeded": true`, with confidence at most `medium`.

5. Stop the port-forward and delete the local copies (`cpa.db*`).
