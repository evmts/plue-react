-- Forward migration from schema version 1 to 2: adds distributed cobuild leases.
--
-- Fresh Docker initializations run 0001_initial.sql followed by this file from
-- /docker-entrypoint-initdb.d in lexical order. Managed Postgres instances
-- running schema version 1 apply this file directly without discarding cached
-- action entries or artifacts.

BEGIN;

ALTER TABLE smithers_build_cache_schema
  DROP CONSTRAINT smithers_build_cache_schema_schema_version_check;

UPDATE smithers_build_cache_schema
SET schema_version = 2
WHERE singleton = true
  AND schema_version = 1;

ALTER TABLE smithers_build_cache_schema
  ADD CONSTRAINT smithers_build_cache_schema_schema_version_check
  CHECK (schema_version = 2);

-- Short-lived distributed cobuild leases.
--
-- `cobuild_id` is the 64 lowercase hex SHA-256 of the attempt context and full
-- action key. `owner` is a fresh 32 lowercase hex generation identifier per
-- acquisition. All transitions are conditional on status, owner, and Postgres'
-- server clock. Rows are never unconditionally deleted. Terminal states
-- ('finished', 'failed') are attempt-specific and expire after a bounded TTL.
CREATE TABLE smithers_build_cobuild_lease (
  cobuild_id text        PRIMARY KEY CHECK (cobuild_id ~ '^[0-9a-f]{64}$'),
  status     text        NOT NULL CHECK (status IN ('leased', 'finished', 'failed')),
  owner      text        NOT NULL CHECK (owner ~ '^[0-9a-f]{32}$'),
  expires_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX smithers_build_cobuild_lease_expires_idx
  ON smithers_build_cobuild_lease (expires_at, cobuild_id);

-- Bounded cleanup of expired cobuild leases and expired terminal records.
--
-- Never deletes active leases or unexpired terminal records. Uses
-- `FOR UPDATE SKIP LOCKED` so cleanup stays out of concurrent cobuild
-- transitions' way.
CREATE FUNCTION smithers_build_release_cobuild_leases(cutoff timestamptz, budget integer)
RETURNS bigint LANGUAGE sql AS $$
  WITH doomed AS (
    SELECT cobuild_id
    FROM smithers_build_cobuild_lease
    WHERE expires_at <= cutoff AND expires_at <= statement_timestamp()
    ORDER BY expires_at
    LIMIT greatest(coalesce(budget, 0), 0)
    FOR UPDATE SKIP LOCKED
  ), gone AS (
    DELETE FROM smithers_build_cobuild_lease
    WHERE cobuild_id IN (SELECT cobuild_id FROM doomed)
    RETURNING 1
  )
  SELECT count(*) FROM gone;
$$;

COMMIT;
