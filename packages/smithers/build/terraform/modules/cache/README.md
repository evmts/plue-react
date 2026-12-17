# Self-hosted remote cache module

This Terraform module deploys a self-hosted Postgres-backed remote build cache
and distributed cobuild coordinator that matches the Cloudflare Worker+D1+R2
protocol under [`../../../infra/`](../../../infra/README.md).

## Routes and authorization

- `GET|PUT|DELETE /ac/{keyDigest}`: action-cache entries (immutable
  first-valid-result-wins publication, optional journal provenance fencing).
- `GET|HEAD|PUT /cas/{digest}` and `POST /cas/findMissing`: content-addressed
  artifact blobs stored in Postgres with SHA-256 `CHECK` verification.
- `POST /cobuild/{cobuildId}`: distributed cobuild leases, write bearer
  credential only (`403` for read credentials before the body is read; `401`
  without a valid token; loopback-only empty-token development mode admits all
  methods).
- `GET|HEAD /healthz`: unauthenticated readiness check verifying Postgres
  `smithers_build_cache_schema.schema_version = 2`.

## Distributed cobuild leases

`POST /cobuild/{cobuildId}` accepts a 64 lowercase hex `{cobuildId}` (SHA-256
of the attempt context and full action key) and a bounded (1 KiB) JSON body:

```json
{ "op": "acquire", "owner": "0123456789abcdef0123456789abcdef" }
```

Valid operations are `acquire`, `renew`, `finish`, and `fail`; `owner` is a
fresh 32 lowercase hex generation identifier per acquisition. Responses are
HTTP `200` JSON:

```json
{ "state": "owned", "retryAfterMs": 10000 }
```

- Leases last 30 seconds (`30_000` ms) on PostgreSQL's server clock
  and renew every 10 seconds (`retryAfterMs: 10000`).
- Contended waiters receive `state: "busy"` with `retryAfterMs` clamped to
  `1..2000` ms (bounded by remaining lease duration).
- Terminal states (`finished`, `failed`) are attempt-specific, expire after
  1 hour (`3_600_000` ms), and never write failed builds into `/ac`.
- Every transition is atomic and conditional on status, owner, and server time.
  Stale or expired generations receive `state: "lost"` and never finish, fail,
  renew, or overwrite a newer owner. Rows are never unconditionally deleted.
- Waiter `acquire` polls (`busy`, `finished`, `failed`) and expired same-owner
  retries settle in a single lock-free `SELECT` without taking advisory/row
  locks or mutating rows. Each newly acquired lease or expired takeover runs
  bounded inline cleanup (`LIMIT 16`, `FOR UPDATE SKIP LOCKED`) of rows expired
  past a 60-second grace window after securing its own row.

### Stale-owner fencing of `PUT /ac/{keyDigest}`

A cobuild owner publishes its result with both
`Smithers-Cobuild-Id: <64 lowercase hex>` and
`Smithers-Cobuild-Owner: <32 lowercase hex>`. One header without the other, a
malformed value, or a repeated header returns `400` before the body is read.

The publication transaction locks the matching owner's active lease row
`FOR SHARE` before testing `expires_at > clock_timestamp()`. A blocked
request can outlive its lease. Renewal and finalization also test expiry
after acquiring their row locks.
The row lock conflicts with takeover, renewal, `finish`, `fail`, and cleanup,
and is held to commit, so no other generation can own the lease between the
check and the write. An owner that expired, was taken over, is already
terminal, or never acquired gets `412` with JSON code `COBUILD_LEASE_LOST` and
stores nothing. Publish with the fence first, then `finish`. Publications
without the headers are unchanged.

## Schema migrations and cleanup

The module mounts [`migrations/`](./migrations/) read-only to
`/docker-entrypoint-initdb.d`:

1. [`migrations/0001_initial.sql`](./migrations/0001_initial.sql): schema
   version 1 (artifacts, action entries, references, and entry/artifact release
   functions).
2. [`migrations/0002_cobuild_leases.sql`](./migrations/0002_cobuild_leases.sql):
   forward migration from schema version 1 to 2 adding
   `smithers_build_cobuild_lease`, its `expires_at` index, and
   `smithers_build_release_cobuild_leases(cutoff timestamptz, budget integer)`.

Fresh Docker volumes run both SQL files automatically in lexical order.
For existing Docker volumes and managed databases running schema version 1,
apply `migrations/0002_cobuild_leases.sql` directly before replacing the
service container. Startup refuses an unmigrated version 1 database before
binding its HTTP listener. Coordinate the rollout because the old service's
readiness check expects version 1.

To drain expired cobuild rows explicitly outside inline `acquire` cleanup:

```sql
SELECT smithers_build_release_cobuild_leases(now() - interval '60 seconds', 500);
```
