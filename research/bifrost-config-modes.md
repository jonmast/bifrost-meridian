# Bifrost config modes: what needs the config store

Research for [#2](https://github.com/jonmast/bifrost-meridian/issues/2) (part of map #1). This file reports facts and trade-offs only. The choice of mode belongs to the downstream grilling ticket (#9).

**Sources:** the Bifrost repo at `main` commit [`cefde78`](https://github.com/maximhq/bifrost/tree/cefde78ba0e574f03da111e3fdcb9f4286e5ccc4) (2026-09-24; `transports/version` = **2.2.3**; Helm chart **2.1.43**), docs.getbifrost.ai (the MDX source is in that repo under `docs/`), and a throwaway prototype of the `docker.io/maximhq/bifrost:v2.2.3` image. For readability, code links below use `main`. Line numbers refer to `cefde78`.

## TL;DR

- **Config modes.** File-only mode (`config_store.enabled: false`) loads `config.json` into memory. Nothing that is backed by config can be edited through the UI or API, and every change needs a restart. Leaving out `config_store` does **not** give you file-only mode: Bifrost creates a default SQLite `config.db` instead.
- **Governance breaks in file-only mode on v2.2.3.** This covers virtual keys, budgets, rate limits, routing rules and admin auth. If `config.json` has a `governance` section and the config store is disabled, **startup fails**, and I reproduced this. Without a `governance` section, the governance plugin fails to initialise, the routing plugin is disabled, and there is no VK enforcement and no admin auth. Upstream bug [maximhq/bifrost#3298](https://github.com/maximhq/bifrost/issues/3298) is open.
- **The log store is independent of the config store.** Request logs and the request-history UI work in file-only mode (verified).
- **Provider keys and plugins.** In file-only mode both are declared in the file only; API add, update and delete return errors. With a config store, UI and API edits apply live and are persisted.
- **What happens to UI edits:**
  - DB mode with `source_of_truth: "split"` (the default): UI edits survive restarts until the matching entity changes in `config.json`, and then the file wins.
  - `source_of_truth: "config.json"`: UI edits are reverted on every restart.
  - File-only mode: no edits are possible.
- **The Helm chart cannot produce file-only mode.** With `storage.configStore.enabled=false` the chart just leaves out `config_store`, so Bifrost falls back to SQLite.
- **SQLite on a PVC vs Postgres 16+:**
  - SQLite: the chart deploys a StatefulSet with an RWO PVC. It runs as a single process, needs no external dependency, and has no migration path to Postgres later.
  - Postgres: the chart deploys a Deployment with no PVC. It needs PG ≥16, a UTF8 database, a role that can run DDL and create matviews, and no transaction-mode PgBouncer. Two pools of 50 connections each per process by default. It does **not** unlock multi-replica for OSS.

---

## 1. The modes

| Setup | Config store | UI/API edits | Startup |
|---|---|---|---|
| No `config.json` | default SQLite `config.db` in app-dir | yes | defaults, runtime changes go to SQLite |
| `config.json`, `config_store` **omitted** | default SQLite `config.db` | yes | file reconciled into SQLite, then DB state is used |
| `config.json`, `config_store.enabled: true` | SQLite or Postgres | yes | file reconciled into the store, then DB state is used |
| `config.json`, `config_store.enabled: false` | none | "Unavailable for config-backed surfaces" | file loaded into memory; "changes require restart" |

Source: [docs: Source of Truth & Reconciliation](https://docs.getbifrost.ai/deployment-guides/config-json/source-of-truth) ([mdx](https://github.com/maximhq/bifrost/blob/main/docs/deployment-guides/config-json/source-of-truth.mdx)). The code matches the docs. In [`initStores`](https://github.com/maximhq/bifrost/blob/main/transports/bifrost-http/lib/config.go) (`lib/config.go` L1068–1100), a nil `ConfigStoreConfig` creates a default SQLite store, and only `enabled: false` leaves `ConfigStore` nil.

**Reconciliation in DB mode (`source_of_truth`):**

- `split` (default): the file seeds the DB. UI/API edits are kept while the matching file entity is unchanged. If you change that entity in the file, the file version wins on the next start. Rows that exist only in the DB are **never pruned**.
- `"config.json"`: sections present in the file are authoritative on every start and revert UI edits. An *empty* section (for example `"plugins": []`) prunes rows that exist only in the DB. A *missing* section leaves them alone.

Source: the same page.

## 2. Feature-by-feature

| Feature | File-only (`enabled: false`) | With config store |
|---|---|---|
| **Providers and provider keys** | Loaded from `config.json` into memory. `POST /api/providers` → `500 "Failed to initialize provider after add: config store not found"` (verified). `ReloadProvider` returns "config store not found" ([server.go L946](https://github.com/maximhq/bifrost/blob/main/transports/bifrost-http/server/server.go)). | Full CRUD from the UI/API, applied live. Keys are encrypted at rest with `encryption_key`. |
| **Client config** (`client.*`) | From file. `PUT /api/config` → `500 "Config store not initialized"` (verified; [handlers/config.go L300](https://github.com/maximhq/bifrost/blob/main/transports/bifrost-http/handlers/config.go)). | Editable live. |
| **Virtual keys, budgets, rate limits, customers, teams** | **Broken on v2.2.3.** The governance plugin can load from memory ([`loadFromConfigMemory`](https://github.com/maximhq/bifrost/blob/main/plugins/governance/store.go), store.go L315–324; it logs "running in memory only mode"). Route registration then calls `NewGovernanceHandler`, which returns `"config store is required"` ([handlers/governance.go L270](https://github.com/maximhq/bifrost/blob/main/transports/bifrost-http/handlers/governance.go)), and the server aborts with `failed to bootstrap server: failed to initialize routes: failed to initialize governance handler: config store is required` (verified). Without a `governance` section, the plugin errors (`governance config is nil`), is marked `error`, and startup continues with **no VK enforcement**. Even if this were fixed, budget and rate-limit usage would live only in memory: all DB dump and reset paths are no-ops when `configStore == nil` (store.go L2652, L2694, L2970, L3039; tracker.go L346), so the counters reset on every restart. | Works (verified). VK required when `enforce_auth_on_inference: true` (401 without a VK). The rate limit enforced 2/2 and then returned 429. **Usage persisted across a restart**: still 429 after the restart, with `request_current_usage=2` read back. |
| **Routing rules** (CEL) | The routing plugin loads only if the governance plugin loaded ([server/plugins.go](https://github.com/maximhq/bifrost/blob/main/transports/bifrost-http/server/plugins.go) L259), so it is disabled. The routing API handler is skipped (server.go L2449). Rules that use `provider_key_name` refs fail outright without a store (lib/config.go `resolveGovernanceKeyReferences`). | Works, and can be edited from the UI. |
| **Admin auth (UI/API login)** | `auth middleware requires config store, skipping auth middleware initialization` (server.go L2937, logged at startup). The management API and UI are **unauthenticated** in file-only mode. | `governance.auth_config` (username and password) protects the UI/API. |
| **Log store and request-history UI** | Independent of the config store ([initStores](https://github.com/maximhq/bifrost/blob/main/transports/bifrost-http/lib/config.go) L1107+). If `logs_store` is omitted, Bifrost still creates SQLite `logs.db`. Verified: two inference calls then `GET /api/logs` → `total_count 2`, both `success`. Retention comes from file `client.log_retention_days` (server.go L2817–2828). The upstream multinode guide pairs file-only config with a Postgres logs store ([docs](https://docs.getbifrost.ai/deployment-guides/how-to/multinode)). | Same, and retention and log settings can be edited in the UI. |
| **Plugin config (built-in and custom `.so`)** | Declared in the `plugins` array and loaded at startup. `GET /api/plugins` works and shows status. Create, update and delete → `400 "... not supported when configstore is disabled"` ([handlers/plugins.go](https://github.com/maximhq/bifrost/blob/main/transports/bifrost-http/handlers/plugins.go) L280, L381, L538). | Plugin rows live in the DB. An update from the UI/API persists **and hot-reloads** the plugin (`ReloadPlugin`/`RemovePlugin`, plugins.go L512–527). File plugins are reconciled per `source_of_truth`. |
| **Prompts plugin** | Disabled ("requires config store for prompt repository", server/plugins.go L219). | Enabled. |
| **Webhooks dispatcher, Sidekiq background jobs, OAuth/temp-token sweepers, MCP tool persistence, virtual MCPs** | Not started or skipped (server.go L2857, L3009, L2366, L429, L2504). | Enabled. |
| **Model catalog and pricing** | "Downloads the pricing sheet directly into memory on every startup" ([docs: model catalog](https://github.com/maximhq/bifrost/blob/main/docs/architecture/framework/model-catalog.mdx)). Pricing overrides are allowed in file-only mode ([example](https://github.com/maximhq/bifrost/blob/main/examples/configs/withpricingoverridesnostore/config.json)), **but** that example has a `governance` section, so it hits the same bootstrap failure on v2.2.3. | Cached in the DB and synced on an interval. |

### The file-only governance bug

- [#1912](https://github.com/maximhq/bifrost/issues/1912) ("Governance crashes on startup without config_store") was closed as fixed.
- [#3298](https://github.com/maximhq/bifrost/issues/3298) ("File-only config with governance crashes because API handler requires config_store") is **open**. A commenter reproduced it on v1.5.0 with chart 2.1.13.
- I reproduced it on v2.2.3 with a minimal file-only `config.json` that contains a single VK, budget and rate limit.

Upstream **documents** file-only mode as a supported setup for multinode OSS, but it currently cannot run governance.

## 3. What happens to UI edits

- **File-only:** no edits are possible to providers, keys, client config, plugins or governance. The API rejects them with 4xx/5xx errors. A restart re-reads `config.json`, and the ConfigMap is the only source.
- **DB mode, `split`:** edits are written to the DB and applied live on that node. I verified that a VK `description` edit made via `PUT /api/governance/virtual-keys/vk-1` survived a restart. If the matching entity later changes in `config.json`, the file version wins for that entity on the next start. Removing an entity from the file does not delete it from the DB.
- **DB mode, `config.json` source of truth:** edits are applied live but reverted on the next restart or redeploy, for every section present in the file.
- **Multi-replica (OSS):** DB-backed edits update only the node that served the request. Other nodes never re-read the DB, so they drift until they restart. Upstream: "Running multiple OSS Bifrost nodes with a Postgres backend is not supported" ([multinode docs](https://docs.getbifrost.ai/deployment-guides/how-to/multinode)). This is out of scope for #1 (single user, no HA), but it means Postgres does **not** buy replicas.

## 4. Helm chart behaviour (chart 2.1.43)

- `storage.configStore.enabled` defaults to `true`. `storage.mode` defaults to `sqlite`.
- Setting `storage.configStore.enabled=false` makes the chart **omit** the `config_store` key. It does not render `enabled: false` ([`_helpers.tpl`](https://github.com/maximhq/bifrost/blob/main/helm-charts/bifrost/templates/_helpers.tpl) L924–949). I verified this with `helm template`: `config_store` appears 0 times, and the chart still renders a StatefulSet. Bifrost therefore creates a default SQLite `config.db` (see §1). **True file-only mode is not reachable through the chart's generated `config.json`.** The chart has no raw config override value.
- Storage topology ([docs: Helm storage](https://docs.getbifrost.ai/deployment-guides/helm/storage)):
  - If any store uses SQLite, the chart deploys a **StatefulSet** with a PVC (default 10Gi, RWO).
  - If both stores use Postgres, it deploys a **Deployment** with no data PVC.
  - Config on Postgres with logs on SQLite still needs a StatefulSet.
- External Postgres takes `postgresql.external.existingSecret` and `passwordKey`, which fits the standing rule that "charts take `existingSecret`".

## 5. SQLite-on-PVC vs Postgres 16+ (CNPG)

| | SQLite on PVC | Postgres 16+ (CNPG) |
|---|---|---|
| Chart workload | StatefulSet with an RWO PVC for `/app/data` (config.db and logs.db) | Deployment with no data PVC, if both stores are PG ([runtime contract](https://docs.getbifrost.ai/deployment-guides/runtime-contract)) |
| Replicas | "Keep one Bifrost process attached to each SQLite database. A shared SQLite file cannot be used to coordinate several replicas." (runtime contract) | OSS multi-replica is still unsupported (multinode docs), so in practice you get one replica either way |
| Rollouts | RWO plus StatefulSet means stop-then-start, with a short downtime on each upgrade | A Deployment can surge, but two pods briefly hold in-memory state (the drift issue above). Harmless for a single user. |
| Hard requirements | A writable `/app/data` for UID 1000 (the entrypoint refuses to start otherwise; on k8s set `fsGroup`) | **PG ≥16** (startup fails on older servers), a **UTF8** database (create it from `template0`), and a role that can run DDL and create and refresh **materialized views** for the logs store ([setting-up](https://github.com/maximhq/bifrost/blob/main/docs/quickstart/gateway/setting-up.mdx) L254–296) |
| Pooling | n/a | Migrations use advisory locks. "PgBouncer in transaction pooling mode … migrations may fail", so connect directly to the CNPG `-rw` service or a session-mode pooler. Default pools are 50 open / 5 idle per store per process (100 max total) ([runtime contract](https://docs.getbifrost.ai/deployment-guides/runtime-contract)). |
| Ongoing DB load | none beyond the file | The logs-store matview refresh defaults to every **1m**. It skips when there is no activity, and a 10m safety refresh always runs. Tunable or `"off"` via `matview_refresh_interval` ([storage docs](https://docs.getbifrost.ai/deployment-guides/config-json/storage)). |
| Backup and restore | Copy or snapshot the PVC (SQLite files) | CNPG's own backup and PITR tooling |
| Switching later | "Upgrading from SQLite to PostgreSQL requires a data migration - the two stores are not compatible" ([Helm storage](https://docs.getbifrost.ai/deployment-guides/helm/storage)). No migration tool is documented. | Same in reverse |
| Mixing | Allowed: config and logs stores are configured independently (for example config on PG and logs on SQLite, or the reverse). The chart shares one PG connection unless `storage.logsStore.postgres.enabled`. | |
| Enterprise | Not supported | Required (only relevant if Enterprise is ever considered) |

**Context from the cluster (not from Bifrost).** Both options put data on node-local or replicated storage that the cluster already has:

- SQLite would sit on a Bifrost PVC. That could be `linstor-ssd-r2-v2`, as the map's standing notes list it.
- Postgres would sit in a CNPG cluster. The ticket says it runs on `local-path`, which is node-pinned unless CNPG runs multiple instances.

Which of these is acceptable for losing VK usage counters or request history is a decision for #9.

## 6. Trade-offs for the grilling ticket (no decision made here)

- **File-only mode:** GitOps-pure, with no database. On v2.2.3 it gives **no virtual keys, budgets, rate limits, routing rules or admin auth**, because of #3298. The management API is open (LAN only, per #1). The chart can't render this mode without replacing its generated config.
- **DB-backed with `split`:** everything works, and UI tweaks persist. `config.json` in git seeds the DB but can drift from it, because rows that exist only in the DB are never pruned.
- **DB-backed with `source_of_truth: "config.json"`:** everything works, and git stays authoritative for the sections present in the file, while runtime usage counters still persist in the DB. UI edits are temporary until the next restart. Watch for empty sections that prune rows.
- **SQLite vs Postgres:** SQLite is simplest (the chart default, one PVC, one replica). Postgres adds CNPG coupling and some requirements (PG16, UTF8, no txn pooler, matview load) but buys no replicas in OSS.

## Prototype notes (throwaway)

These checks ran against `docker.io/maximhq/bifrost:v2.2.3`, with `--network host` and a local Python mock of the OpenAI API:

1. File-only mode with a `governance` section: bootstrap failed with a governance handler error.
2. File-only mode without `governance`: the server started with `plugin status: governance - error` and auth middleware skipped. Provider add returned 500, config PUT returned 500, plugin listing worked, and inference plus `/api/logs` worked.
3. SQLite config store with the same governance section:
   - A request without a VK returned 401.
   - With a VK, requests 1 and 2 returned 200 and request 3 returned 429.
   - After a VK edit through the API and a restart, the edit persisted and the next request still returned 429 (usage persisted).
