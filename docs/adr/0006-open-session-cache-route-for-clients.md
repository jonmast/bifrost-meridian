# An open per-Session cache route for Clients

Sextant serves `GET /v1/cache/{sessionID}` without auth, on the same Ingress as `/v1/quota` and `/v1/usage`. It returns one Session's **Cache Expiry** and how its newest request fared (hit or **Cache Miss**, its **Miss Cause**, the tokens it wrote), and nothing else. The OpenCode Client Plugin's TUI polls it for its cache widget, and the Pi extension for its footer cache status: OpenCode's own message data has cache read and write totals but not the 5m/1h split, so only Sextant knows a Session's TTL. `/v1/sessions` stays behind forward-auth with the session cache UI, because it lists every Session's ID and carries Meridian's telemetry.

Asking for a Session needs its ID. Neither OpenCode's nor Pi's Session IDs are secret, but they aren't listed anywhere open either, and the route reveals token counts and timings, like `/v1/usage`, never content or models.

## Considered Options

- **Open `/v1/sessions` to Clients:** rejected. It lists every Session, so anyone could enumerate them and read their Meridian telemetry.
- **Credentials in the Client Plugin for the forward-auth (tinyauth):** rejected. That puts a login secret in OpenCode config, and the forward-auth is built for browsers.
- **No Sextant, guess the TTL in the client (subagent 5m, else 1h, after ADR 0003):** rejected. It copies Meridian's patch logic instead of measuring what was written, and the widget and the panel would compute Miss Causes twice and disagree.

## Consequences

- `scripts/check-chart.sh` asserts the open Ingress's paths, so a route can't become public by accident.
- Anything added to `/v1/cache` is public: it must stay token counts and timings.
