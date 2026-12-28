# Sextant, a Telemetry Hub, replaces the Quota Service

Blood Meridian serves the same telemetry ([ADR 0010](0010-blood-meridian-one-claude-code-process-per-session.md)); Sextant reads whichever of the two the chart's `anthropic-upstream` Service selects.

The Quota Service becomes Sextant. It keeps polling Quota as before and also copies two more sources into its Postgres, joined per request: the Gateway's request logs, read through Bifrost's `/api/logs` HTTP API, and Meridian's per-request telemetry and token-health alerts (`/telemetry/requests`, `/telemetry/logs?category=token`). It serves a session cache UI, a port of the CPA session-cache panel (`~/cpa-quota-api-extension/sessioncache`), and aggregates in SQL. No source can answer "which Sessions miss the prompt cache, and what does that cost in Quota" alone: Meridian keeps its telemetry in memory (its last 1,000 requests and 500 log entries, lost on restart), the Gateway only sees requests as clients sent them, and neither knows Quota.

The join needs one ID on both sides. Bifrost uses an incoming `x-request-id` as its log ID and Meridian uses it as its `requestId`, but Bifrost doesn't forward the ID it generates itself. So the Client Plugin and the Pi extension set a fresh `x-request-id` on every request. They name the Session in `x-bf-session-id`, since Bifrost doesn't read `x-opencode-session`, the only session header Go requests carry. They send the parent Session as `x-bf-lh-parent-session-id`: the Client Plugin strips `x-parent-session-id` so Meridian can't bind a request to the wrong session, and Bifrost stores `x-bf-lh-*` headers in the log's metadata without forwarding them. Each HTTP attempt gets its own ID, because clients retry with the headers they already built and a retry is its own log row.

## Considered Options

- **Meridian persistence only (`MERIDIAN_TELEMETRY_PERSIST`):** rejected. It keeps Meridian's history but joins nothing and stays inside Meridian's dashboard.
- **A second service beside the Quota Service:** rejected. It would duplicate the polling, backoff and storage, and the data to join would sit in two databases.
- **Reading Bifrost's Postgres tables directly:** rejected. Their layout changes with Bifrost upgrades; `/api/logs` is what Bifrost's own UI uses.
- **Prometheus and Grafana:** not available. The homelab runs neither, and Meridian's `/metrics` has no cache data and resets with its in-memory buffer.

## Consequences

- `/v1/quota*` keeps its paths and shapes, so the Client Plugin and Pi extension keep working. Renaming the image, chart values and `quota.homelab.jonmast.com` is a separate change.
- Without the `x-request-id` header, Gateway and Meridian rows can't be joined. Clients other than the Client Plugin and Pi extension show Gateway data only.
- More than 1,000 Claude requests between two polls of Meridian lose rows. Sextant detects the gap and reports it rather than hiding it.
- Sextant stores token counts and identifiers, never prompt content.
