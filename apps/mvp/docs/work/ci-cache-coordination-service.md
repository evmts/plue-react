# Coordinating builds in the cache service

The Cloudflare cache accepts short-lived claims in D1 and keeps blobs in R2.
PostgreSQL provides the same protocol for the self-hosted service. A new
owner can take over after expiry. Both backends check current ownership when
accepting a participating result, after the upload. A stale upload therefore
cannot fill an empty result slot. Ordinary cache requests remain compatible.

Apply the [Worker migration](../../../../packages/smithers/build/infra/README.md)
or the [PostgreSQL migration](../../../../packages/smithers/build/terraform/modules/cache/README.md)
before enabling cooperating clients. The optional coordinator requires a
writer. Keep reader access and the sandbox service credentials unchanged.

The database tests include concurrent takeover, a paused owner, a lease
expiring behind a row lock, a future cleanup cutoff and simultaneous claims
on expired keys. The Worker contracts exercise the same outcomes against
the shipped SQLite migrations.
