-- D1 stores short-lived cobuild coordination leases beside action-cache entries.
-- R2 remains the immutable content-addressed blob backend. Every lease
-- transition is conditional on status, owner, and SQLite's server clock; rows
-- are never unconditionally deleted.
CREATE TABLE smithers_build_cobuild_lease (
  cobuild_id    TEXT    PRIMARY KEY CHECK (
    typeof(cobuild_id) = 'text'
    AND length(CAST(cobuild_id AS BLOB)) = 64
    AND length(cobuild_id) = 64
    AND cobuild_id NOT GLOB '*[^0-9a-f]*'
  ),
  status        TEXT    NOT NULL CHECK (status IN ('leased', 'finished', 'failed')),
  owner         TEXT    NOT NULL CHECK (
    typeof(owner) = 'text'
    AND length(CAST(owner AS BLOB)) = 32
    AND length(owner) = 32
    AND owner NOT GLOB '*[^0-9a-f]*'
  ),
  expires_at_ms INTEGER NOT NULL CHECK (
    typeof(expires_at_ms) = 'integer'
    AND expires_at_ms BETWEEN 0 AND 9007199254740991
  ),
  updated_at_ms INTEGER NOT NULL CHECK (
    typeof(updated_at_ms) = 'integer'
    AND updated_at_ms BETWEEN 0 AND 9007199254740991
  )
);

CREATE INDEX smithers_build_cobuild_lease_expires_idx
  ON smithers_build_cobuild_lease (expires_at_ms, cobuild_id);
