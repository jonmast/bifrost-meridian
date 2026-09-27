# Bifrost stores on shared CNPG, log bodies in MinIO

The Gateway's config store and log store both use the cluster's existing shared CNPG Postgres, not the chart's default of SQLite on a PVC. CNPG is already running and backed up, and with both stores on Postgres the chart renders a plain Deployment with no volume. Request and response bodies are offloaded to a MinIO bucket through `logs_store.object_storage`. Only log metadata stays in Postgres, so full-content coding-agent logs, which store the whole conversation on every turn, can't fill the shared cluster's small volume that other apps depend on.

## Considered Options

- **SQLite on a PVC (chart default):** rejected. It needs a StatefulSet with an RWO volume and stop-then-start rollouts, and CNPG removes the need for it.
- **SQLite on NFS:** rejected. SQLite file locking over NFS risks corrupting the database.
- **File-only `config.json`:** rejected. The chart can't render it, and on v2.2.3 it breaks governance and admin auth (upstream #3298).
- **All logs in Postgres, no bucket:** rejected because of the risk of filling the shared 6Gi cluster.

## Consequences

- Switching back to SQLite later requires a data migration, and Bifrost documents no migration tool.
- Bifrost's connection pools must be capped (about 10 open / 2 idle per store), because the cluster's 200 connections are shared with other apps.
- Log retention needs a MinIO lifecycle rule in addition to `client.log_retention_days`, because Bifrost's cleaner isn't confirmed to delete bucket objects.

See [Bifrost config mode](https://github.com/jonmast/bifrost-meridian/issues/9).
