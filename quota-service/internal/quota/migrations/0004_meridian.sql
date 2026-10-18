-- Meridian's side of each request, from /telemetry/requests, and its
-- cache_miss alert, from /telemetry/logs. Null until Meridian's row has been
-- copied; a request the Gateway hasn't logged yet has only these columns.
ALTER TABLE requests
    ADD COLUMN meridian_at                     timestamptz,
    ADD COLUMN adapter                         text,
    ADD COLUMN request_source                  text,
    ADD COLUMN meridian_model                  text,
    ADD COLUMN mode                            text,
    ADD COLUMN is_resume                       boolean,
    ADD COLUMN is_passthrough                  boolean,
    ADD COLUMN lineage_type                    text,
    ADD COLUMN sdk_session_id                  text,
    ADD COLUMN meridian_status                 integer,
    ADD COLUMN meridian_error                  text,
    ADD COLUMN profile_id                      text,
    ADD COLUMN route_kind                      text,
    ADD COLUMN queue_wait_ms                   double precision,
    ADD COLUMN ttfb_ms                         double precision,
    ADD COLUMN upstream_duration_ms            double precision,
    ADD COLUMN total_duration_ms               double precision,
    ADD COLUMN meridian_input_tokens           bigint,
    ADD COLUMN meridian_output_tokens          bigint,
    ADD COLUMN meridian_cache_read_tokens      bigint,
    ADD COLUMN meridian_cache_creation_tokens  bigint,
    ADD COLUMN meridian_cache_hit_rate         double precision,
    ADD COLUMN cache_miss_alert_at             timestamptz,
    ADD COLUMN cache_miss_alert_level          text,
    ADD COLUMN cache_miss_alert                text;

-- A row from Meridian alone has no Gateway start time; prune it by when
-- Meridian saw it.
CREATE INDEX requests_meridian_only ON requests (coalesce(meridian_at, cache_miss_alert_at)) WHERE at IS NULL;
