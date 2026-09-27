CREATE TABLE profile_seed (
    upstream    text             NOT NULL,
    day_type    text             NOT NULL CHECK (day_type IN ('weekday', 'weekend')),
    hour        integer          NOT NULL CHECK (hour BETWEEN 0 AND 23),
    weight      double precision NOT NULL,
    imported_at timestamptz      NOT NULL,
    source_days integer          NOT NULL,
    PRIMARY KEY (upstream, day_type, hour)
);
