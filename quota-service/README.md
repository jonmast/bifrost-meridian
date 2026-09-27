# Quota Service

Polls Claude **Quota** from Meridian (`GET /v1/usage/quota`, windows `5h`, `7d`) and OpenCode Go **Quota** from opencode.ai (`GET /zen/go/v1/usage`, windows `rolling`, `weekly`, `monthly`), stores one sample per window in Postgres, and serves it. Each Upstream polls on its own schedule and fails independently. A separate Go module, outside the Plugin `go.work`; run Go commands here with `GOWORK=off`.

```sh
quota-service serve
quota-service import-cpa --sqlite <file> --dsn <postgres>   # one-shot CPA seed; see docs/runbooks/import-cpa.md
```

## Config (env)

| Var | Default | |
|---|---|---|
| `DATABASE_URL` | required | Postgres DSN. Migrations run at startup; pool max 3. |
| `MERIDIAN_URL` | `http://meridian:3456` | |
| `MERIDIAN_API_KEY` | empty | Sent as `x-api-key`. |
| `OPENCODE_GO_URL` | `https://opencode.ai` | |
| `OPENCODE_GO_API_KEY` | empty | Sent as `Authorization: Bearer`. The Go key from `bifrost-secrets`, the same one Bifrost's `opencode-go` provider uses. |
| `POLL_INTERVAL` | `5m` | Go duration. Default for every Upstream. |
| `CLAUDE_POLL_INTERVAL` | `POLL_INTERVAL` | |
| `OPENCODE_GO_POLL_INTERVAL` | `POLL_INTERVAL` | |
| `LISTEN_ADDR` | `:8080` | |
| `TZ` | `America/New_York` (image) | |

## API

- `GET /v1/quota`: latest sample per Upstream and window. `utilization` is a percentage (0–100); `stale` is true once `fetched_at` is older than 3× that Upstream's poll interval; `last_error` is the Upstream's most recent poll failure (in memory, so a restart clears it), or `null` after a success. A poll lacking any of the Upstream's windows is a failure. Upstreams are `claude` and `opencode-go`.

  ```json
  {"upstreams": {"claude": {"last_error": null, "windows": {
    "5h": {"utilization": 42, "resets_at": "…", "fetched_at": "…", "stale": false,
           "projected_exhaustion": null, "verdict": "on_track", "confidence": "low"}}}}}
  ```

  Projection (ported from CPA): `verdict` is `will_exhaust` above 100% projected at reset, `tight` from 90%, else `on_track`; `projected_exhaustion` is when 100% is reached before `resets_at`, else `null`. The projection scales current utilization by a weekday/weekend × hour rate profile built at query time from the last 35 days of that window's samples (rises between consecutive samples; a drop or a changed `resets_at` is a reset, and only the post-reset level counts). Under 20 samples the profile is flat (clock ratio) and `confidence` is `low`; otherwise it is `low`, `medium` from 7 distinct days, `high` from 21. Day and hour follow `TZ`. Windows without a fixed cycle or `resets_at` get `null` for all three.

  Seed: `import-cpa` stores one weekday/weekend × hour shape per Upstream from CPA's `usage_buckets` (normalized to 1 per day type), used for all of that Upstream's windows. The profile becomes `w·seed + (1−w)·native` (native also normalized per day type), with `w = max(0, 1 − native_distinct_days/21)`. While `w > 0` the window carries `"seeded": true`, the seed's `source_days` add to the distinct days for confidence, and confidence is capped at `medium`; afterwards `seeded` is omitted.
- `GET /healthz`: 200 when the process is up and the database is reachable, else 503.

## Tests

`go test ./...` runs the service in-process against a Postgres testcontainer and stub Meridian and opencode.ai servers, driving only HTTP. With Podman: `DOCKER_HOST=unix://$XDG_RUNTIME_DIR/podman/podman.sock TESTCONTAINERS_RYUK_DISABLED=true`.
