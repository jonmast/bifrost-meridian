-- One row per request ID, joined across sources. The Gateway columns come
-- from Bifrost's request log and stay null until it has been copied.
CREATE TABLE requests (
    request_id            text PRIMARY KEY,
    at                    timestamptz,
    status                text,
    provider              text,
    model                 text,
    stream                boolean,
    latency_ms            double precision,
    session_id            text,
    parent_session_id     text,
    prompt_tokens         bigint,
    output_tokens         bigint,
    cache_read_tokens     bigint,
    cache_write_tokens    bigint,
    cache_write_5m_tokens bigint,
    cache_write_1h_tokens bigint
);

CREATE INDEX requests_session ON requests (session_id, at) WHERE session_id IS NOT NULL;
CREATE INDEX requests_parent ON requests (parent_session_id) WHERE parent_session_id IS NOT NULL;
CREATE INDEX requests_at ON requests (at);

-- Where each incremental source resumes reading.
CREATE TABLE source_cursors (
    source    text PRIMARY KEY,
    resume_at timestamptz NOT NULL
);
