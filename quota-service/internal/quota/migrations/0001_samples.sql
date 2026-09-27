CREATE TABLE samples (
    upstream    text             NOT NULL,
    "window"    text             NOT NULL,
    observed_at timestamptz      NOT NULL,
    utilization double precision NOT NULL,
    resets_at   timestamptz,
    PRIMARY KEY (upstream, "window", observed_at)
);
