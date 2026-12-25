# PORT-4163 — Recover an offline issue index without replaying it

This is an original Python/SQLite experiment, not an Electric client,
deployment recipe, migration, or replacement for the journal-backed
operational shards in decision 0170. No package installs or network required.

From this directory, run:

    python3 recovery.py test
    python3 recovery.py demo
    python3 recovery.py bench

A developer needs durable, exact list/search/count results even after a
device's Electric handle has expired. The installed corpus can be displayed
as stale offline; it becomes fresh only when a complete consistent cut
commits. A valid Electric cursor is still better for sparse updates. The
experiment targets an expired cursor, not normal streaming sync.

The authority keeps revision stamps for 64-item number ranges in the same
transaction as row changes. The device sends its persisted receipt; one reply
includes a complete manifest with bucket row counts plus replacement rows for mismatching ranges
(including empty ranges). A read transaction pins manifest and rows to the
same snapshot. The device either installs all replacements and the receipt
together or keeps the previous offline view. Old ranges cannot disappear
without a new epoch; do not reuse an epoch when restoring source metadata.
The scope in this experiment is a single repo/shape/schema. Real deployments
must preserve existing scope and authorization semantics; those are not
implemented or assessed here.

The first lane rebuilds with a projected Electric-shaped JSON log after a
lost handle. The second does the identical rebuild over gzip. These are
original semantic models, not execution of the SDK or Electric. The third
refreshes ranges, also over gzip at level 6. The bench uses the same
generated rows for all lanes, verifies exact rows plus global counts and
filtered search, and reports five-run medians. Bytes include synthetic
request and response bodies, not HTTP/TLS headers, the prior 409, or
latency. The healthy-log column is a gzip response-body-only control (it
uses full row values and is not a measured time or a production trace).
Device/authority times are in-memory SQLite elapsed samples, not a
browser, Postgres, WAL-on-disk or mobile-network benchmark. The file-backed
test does exercise reopen and rollback, not power-failure durability.
