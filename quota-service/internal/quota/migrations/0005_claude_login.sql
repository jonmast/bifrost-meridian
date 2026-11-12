-- The Claude Login Sextant reads Claude Quota with (ADR 0009): at most one
-- row, renewed in place. Sextant is its only holder.
CREATE TABLE claude_login (
    id                 boolean PRIMARY KEY DEFAULT true CHECK (id),
    access_token       text        NOT NULL,
    refresh_token      text        NOT NULL,
    expires_at         timestamptz NOT NULL,
    refresh_expires_at timestamptz,
    account            text,
    signed_in_at       timestamptz NOT NULL,
    refreshed_at       timestamptz
);
