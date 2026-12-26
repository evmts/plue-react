# `@smthrs/effect-electric`

## 0.2.0 (unreleased)

### Fixed

- Wait for the device reset before restarting a shape. A watcher recognizes
  its completed reset after promotion. A failed restore or reset ends the
  eviction with a `SyncFailed` defect.
- Check installed cursors on every recovery wait, retire stopped sessions
  on replacement and end outstanding waits when the collection closes.
- Validate progressive snapshots independently of the log, reject malformed
  UTF-8, release unused error bodies and ignore malformed retry dates.
- Use the same wire checks in guarded responses and collections. Attribute
  host callback defects to access checks and preserve bodyless fault responses.
- List the required SQLite core peer in the memory-only setup.

- Electric is called with `redirect: "manual"`, keeping the host's other
  `FetchHttpClient.RequestInit` options. The default fetch transport used to
  follow a redirect, sending Electric's secret to its target and returning
  that target's answer as Electric's. An opaque redirect (status 0) is the
  same no-store 503 as a 3xx.
- A guarded shape's 200 body is bounded while it is read, before any JSON is
  decoded: `maxGuardedBodyBytes`, 16 MiB (`defaultMaxGuardedBodyBytes`) unless
  set. A larger body is cancelled and answered with a bodyless, no-store 502
  without a cursor, recorded with reason `guarded_body_too_large`; `allows`
  and `validate` are never called. It used to be buffered and parsed whole.
- A shape with `rowAccess` is never kept by a browser or CDN. `cache: "public"`
  beside a guard used to pass Electric's `cache-control: public` and `etag`
  through on the filtered 200 and on bodyless polls, so a shared cache could
  answer the next person with rows the guard approved for another. Every
  response of a guarded shape is now `private, no-store` without Electric's
  validators; its handle, offset and cursor headers stay.
- A no-store shape also drops Electric's `last-modified` and `age`.
- A guarded request that Electric, or a cache in front of it, answers with a
  success other than a 200 JSON log or a bodyless 204, 205 or 304 (a 206, for
  one) is a bodyless 502. It used to stream back unfiltered with its cursor.
- No message of a guarded shape carries `old_value`. With `replica=full` a
  delete kept the whole earlier row, and an update the values of a row the
  person could not read before. A batch member that is itself an array is 502.
- A request target that does not parse as a URL is a recorded 400 instead of
  a defect.
- The HTTP client's span for the call to Electric, and a failed call's error,
  show `where` and each `params[n]` as `REDACTED`, as they do `secret`.
  Electric still receives the values.
- Row-access guards refuse every SSE opt-in except a first value of `false`,
  including on public shapes. Abandoned guarded reads and validations now
  record one abort; validation defects return a recorded 500 with a request id.
- Validate every shape batch member before accepting its offset. Malformed
  change, control and event messages stop sync without skipping the batch.
- A row the schema refuses no longer makes `reconnect` skip its batch. Electric
  had taken the batch's offset before decoding stopped the shape, so a shape
  restarted in place asked from the offset after it, and every row in the
  batch, the valid ones included, never reached the device. `reconnect` now
  ends that session and starts one from the last batch the collection
  committed. The same holds for a `parser` that throws and for a 2xx without
  Electric's headers, which `reconnect` could not restart before.
- A shape that stopped 50 times in a row no longer stays stopped. `reconnect`
  left a stop after a failed request to Electric's own restart, which
  `@electric-sql/client` 1.5.28 gives up after 50 stops in a row, so `reconnect`
  then did nothing. Every stop now restarts as a new session. A 2xx without
  Electric's headers stops the shape before Electric sees it, and is no longer
  reported `Succeeded`.

### Added

- `ShapeProxy.Upstream`: an `HttpClient` the proxy calls Electric with in
  place of the request's own, for Electric reached through a private binding
  while the host's other requests keep their client.
- `ShapeSource.gated(source, open)`: a source whose requests wait until
  `open` says `true`, so a collection opens its shape only on demand (signed
  in, or a view showing its rows) and stays loading until then.
- `persist: { schemaVersion }` on `ElectricCollection.make`: the rows and
  Electric's resume state are kept through `@smthrs/effect-tanstack-db`'s
  `Persistence`, restored before the network answers (`restored`), and the
  shape resumes from its stored handle and offset.
- Peer dependency `@tanstack/db-sqlite-persistence-core` 0.4.11.

### Changed

- `ShapeProxy` sends Electric a canonical URL: the forwarded protocol
  parameters and the host's shape and credentials sorted by name, each encoded
  once, so the same shape at the same point of its log is one URL whatever
  order the browser sent, and a cache between the proxy and Electric can key
  on it. Before, protocol parameters went in the browser's order, ahead of
  the shape.

### Removed

- `syncMode: "on-demand"`: a collection holds its whole shape, `eager` or
  `progressive`.
- The `keepOffset` workaround for `@electric-sql/client` 1.5.28, which only
  on-demand subset snapshots needed.
- `"subsets"` from `ShapeSource.Requests`: a collection sends no subset
  requests.
- `ShapeProxy`'s `subset` option and `SubsetPolicy`: the proxy drops a
  browser's `subset__*` parameters like every other parameter outside the
  protocol, never forwarding them, and no longer answers 400 `Invalid subset
  request`. Its log line and span lose `subset`, `refused`,
  `electric.shape.subset` and `electric.shape.refused`.

## 0.1.0 (unreleased)

### Added

- `ElectricCollection.make`: a TanStack DB collection synced from an Electric
  shape, scoped, with every synced row decoded by an Effect `Schema` column by
  column.
- Mutation handlers (`onInsert`, `onUpdate`, `onDelete`) as Effects run with
  the services of the fiber that made the collection.
- `sync`: the shape's sync status as a `Stream` of `Sent`, `Succeeded`,
  `Failed` and `Stopped` events.
- `retry`: the sync policy as an Effect `Schedule`, defaulting to
  `SyncPolicy.defaultPolicy`, and `reconnect`, which ends every wait and
  restarts a stopped shape.
- `awaitTxId` and `awaitMatch`, failing with `AwaitTimeout` or `SyncFailed`.
- `statusOf`: the HTTP status in a failure's cause chain.
- `SyncPolicy.backoff` and `SyncPolicy.defaultPolicy`.
- `ShapeSource`: the service every shape request goes through, real by
  default (`fetchSource`), and `ShapeSource.layerFaulty`, its test
  implementation with `down`, `refuse`, `stall`, `corrupt` and `heal` switches
  for testing unhappy paths without intercepting requests.
- `ShapeProxy.make` and `ShapeProxy.config`: a server-side shape proxy with a
  host-chosen shape, a protocol parameter allowlist, subset requests checked
  against a strict grammar and printed again, Electric's secret added on the
  server, and one span, log line and count per request.
- A workaround for `@electric-sql/client` 1.5.28 moving a live stream's offset
  to every subset snapshot's.
