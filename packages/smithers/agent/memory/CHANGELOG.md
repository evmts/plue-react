# @smthrs/memory

## [Unreleased]

### Added

- `SearchRowsInput.kinds` restricts `searchRows` to facts or notes, and
  `SearchRowsInput.after` continues a single-kind read after a row.
- `Maintenance.layerTtlGc` runs `ttlGc` at build and every ten minutes while
  its scope is open. The Smithers host composes it wherever it builds the
  memory store, so expired facts and their projections are deleted instead of
  only hidden from reads.
- Every `MemoryStore` operation runs in a `MemoryStore.<method>` span with
  shape-only attributes and counts its outcome on
  `smithers_memory_operations`.
- `Recall.BankName`, and `Flows.MAX_REMEMBER_KEY_BYTES` and
  `MAX_REMEMBER_TEXT_BYTES`.
- `RecallSemantic.reconcile(banks, options)` projects again every accepted row
  whose vector is missing or stale, and `RecallSemantic.projectionFailures`
  (`smithers_memory_projection_failures`) counts each failed projection. A
  failed projection used to log once and leave the row out of semantic recall
  until it was rewritten.
- `Embedding.Service.model`, set through `Embedding.make(embedMany, { model })`
  and `Embedding.layer`, names the provider's vector space. Semantic recall
  stamps and filters vectors by it when `Options.model` is absent.
- Migration `0006_recall_order_index` adds `memory_facts_recall_order_idx` on
  `(namespace_kind, namespace_id, updated_at_ms DESC, fact_key)`, the order
  recall pages a bank's facts in, so a page no longer sorts the whole bank.

### Changed

- **Breaking:** note ids and thread ids are unique within a namespace instead
  of globally, as fact keys already were (#4712). `GetNoteInput`,
  `SetNoteStatusInput`, `SupersedeInput`, `GetThreadInput`, `DeleteThreadInput`,
  `ListMessagesInput`, `AppendMessageInput`, `AppendMessageOnceInput`,
  `CompactMessagesInput`, and the inputs of `messageStats` and `deleteMessages`
  require `namespace`, and every statement filters on it. `appendMessage`
  creates a missing thread in that namespace; threads earlier releases created
  this way stay in `global:history`. `listThreadIds` is replaced by
  `listThreadRefs`, which answers `{ namespace, threadId }`, and
  `Maintenance.CompactionOptions.threadId` by `thread`, the same pair.
  Migration `0005_namespace_keys` rebuilds `memory_notes`,
  `memory_note_supersedes`, `memory_threads`, and `memory_messages` with the
  namespace leading every primary and foreign key, keeping every row.

- **Breaking:** `Source.source`, the process-wide default source, is removed.
  Build one with `Source.make()` in the scope that owns the run.
- **Breaking:** `MemoryStore.FtsRow.rank` is the row's 1-based position among
  its namespace's passing matches, shared by ties, and `score` is `1 / rank`.
  Both were the raw BM25 value, which one FTS table computes over every
  namespace of a kind, so one tenant's score moved with another tenant's
  writes. SQLite FTS order now breaks rank ties by record id.
- **Breaking:** `Flows.runRecallFor` treats the policy `maxTokens` as a
  ceiling. A caller may still ask for less; a larger request is lowered to the
  policy budget instead of overriding it.
- Semantic recall, projection and `reconcile` fail with `vector_model_mismatch`
  when `RecallSemantic.Options.model` and the `Embedding` service's `model`
  both name a model and differ. `Embedding.makeInProcess` names
  `Embedding.inProcessModel`.

### Deprecated

- `Maintenance.layerTtlGc` and `Maintenance.TtlGcScheduleOptions`. The layer
  is a forked loop that no engine records. Run `Maintenance.ttlGc` as a step of
  a durable `@smthrs/flow` flow on the host's engine instead, as the Smithers
  host now does. Both exports are removed in the next breaking release (#4714).

### Fixed

- `TestMemory.layer` and `TestMemory.layerWithDatabase` isolate their database
  from fixtures over `TestDatabase.layer`, such as `TestJournal.layer()`. They used
  to share one database within a layer build, and the build failed with
  "Migration 1_journal_initial would be skipped" whenever memory migrated first.
- A namespace id or bank name containing U+0000 is refused with
  `invalid_namespace` at the namespace boundary on every backend. SQLite
  stored such a namespace while PostgreSQL, which cannot hold that character
  in text, failed the call with a `store` database error.

- `Source` keys its memo by `banks` and `primerBanks` as well as
  `(lineageId, iteration)`. A second read of one identity that named another
  bank was answered with the first bank's frozen rows. A value a
  `SnapshotRecorder` replays is refused with `invalid_namespace` when its rows
  name a bank the read did not request.

- Memory writes no longer mistake missing driver row counts for no-op writes.
  Unsupported result shapes now fail and roll back the transaction; safe bigint
  counts are accepted.

- Scoped `remember` examples now name a policy bank, matching the existing
  input schema. New compaction summaries stay before recent messages when
  timestamps tie, including on PostgreSQL with locale collation. Memory
  sources freeze snapshots inside the caller's Effect and share concurrent reads.

- `Maintenance.layerTtlGc` logs a pass that dies and runs the next one. It
  caught typed failures only, so a defect ended the interval fiber without a
  log and expired facts were never deleted again in that process.
- Opening-context primers read notes only. Facts took the newest candidate
  slots, so a primer bank with more recent facts than the window rendered no
  primers.
- Keyword recall pages each bank in reads of `RecallKeyword.pageSize` (512)
  rows per kind and keeps only the rows the byte cap can still select. It read
  every row of every selected bank into memory on each call.
- Reject sparse provider batches and vectors instead of returning incomplete embeddings.
- Keyword recall scores every row of each selected bank. It read only the
  newest `requestedRows * 5` rows, so a bank with more than about 40 records
  lost recall of its older memories.
- `RememberInput` uses the recall bank schema and caps key and text bytes, so
  a model cannot store a fact in a bank recall cannot name or persist an
  unbounded text.
- `Source` never freezes a degraded read, with or without a
  `SnapshotRecorder`; a later read for the identity retries.
- The in-process embedding is documented as a lexical character hash for
  tests and offline runs, not semantic similarity.
- Removed the internal `@slop` review markers from `src` and the published
  `.d.ts`; lint now forbids the tag.

### Changed

- `RecallSemantic.Vector` and `ProjectionInput` now require `recordKind` and
  `recordId` and no longer carry `key`; the SQL vector upsert keeps the newest
  row by `updatedAtMs`, so a late projection cannot replace a newer one.
- Semantic projection is bounded by `Options.projectionTimeout` (default
  5 seconds); a hung embedding provider is logged and dropped instead of
  stalling the decorated write.

## [1.0.0-rc.0] - 2026-09-01

### Added

- Added the durable memory store: namespaced facts with TTL, message threads
  and history, notes with supersession, SQLite full-text search, and the
  authoritative search rows every recall binding ranks.
- Added three recall bindings behind one replaceable slot: keyword, SQLite
  full text, and in-process semantic with vector projection.
- Added the callable `remember` and `recall` flows, the `WithMemory` policy a
  whole flow tree inherits, and `MemoryTrellis` for delegated plans.
- Added `Maintenance.ttlGc`, `limitHistory`, and `compact` as finite Effects
  intended for explicit schedules.
- Added `Source`, the memoized advisory snapshot an agent's opening context
  reads, and the `SnapshotRecorder` port that makes that snapshot durable
  across a resumed process.
- Added `Bank.parse`, the validating bank-name reader, and the public
  `Database` port `makeSqlVectorStore` accepts, so no public signature names a
  blocked `internal/*` type.
- Added the package's documentation site, https://memory.smithers.sh: an
  installation page, a quickstart, concept pages for durability, recall, and
  policies, task guides, a full API reference, an import-surface page, and a
  troubleshooting page keyed by failure code.

### Changed

- Semantic recall now lists only vectors stored under the model it was asked
  for, skips a row whose stored content digest no longer describes its text,
  and no longer fails a whole call because a foreign model appears in the
  namespace. The authoritative store writes no vectors of its own; projection
  is opt-in through `RecallSemantic.decorateStore`.
- Message ids are unique within a thread rather than globally, so a host that
  mints per-thread ids no longer loses every message after the first thread. A
  database carrying the old global key is rebuilt on open.
- TTL garbage collection now removes the expired fact, its full-text
  projection, and its vector rows in one transaction.
- Full-text backfill now indexes the same extracted text live writes index, so
  a fact is searchable by the same terms whichever side of `enableFts` it was
  written on.
- `putFact` serializes the caller's value once and derives the stored JSON, the
  search text, the retained tags, and any projection from that one snapshot.
- `putNote` treats the requested supersession set as immutable creation data
  and no longer compares the mutable `status` field, so a correct idempotent
  retry after a status change succeeds.
- `createThread` performs its insert, conflict check, and read back inside one
  transaction, so a failed read can no longer leave a committed thread the
  caller believes was never created.
- `recall` declares the `sealed` tier it actually needs, so a read-only recall
  nests inside a sealed or compensable envelope.
- `Flows.remember` validates tags against the package tag vocabulary, accepts a
  TTL, and records supplied provenance. Provenance is bound when a host builds
  the handler, through `Flows.runRememberWith(provenance)` or a second argument
  to `Flows.handlersFor`, so every runtime handler stays one-argument and binds
  to `FlowBinding.make` as-is.
- A read `limit` counts rows that pass every filter, not rows the query touched.
  Status and supersession are answered in SQL, and a tag-filtered read walks the
  namespace in bounded pages, so `listNotes`, `searchRows` and `searchFts` no
  longer return short answers while matching rows remain. `searchFts` resolves
  its ranked matches by id instead of through a recency window.
- Recall inputs carry published ceilings on bank count, bank name length, query
  bytes, `maxTokens`, and tag-group count; tag groups carry a depth and node
  bound and are matched iteratively; and recall de-duplicates on the resolved
  namespace, so aliased bank names no longer multiply results or scans.
- `withMemory` decodes, detaches, and deep-freezes the policy it attaches.
- Argument failures now return `invalid_argument` with a path to the offending
  field, distinct from the `store` code a backend failure returns. Added
  `idempotency_conflict` and `vector_model_mismatch`. Every id conflict answers
  `idempotency_conflict`, `createThread` and `compactMessages` included, so a
  replaying caller can tell a landed retry from a broken backend.
- Content digests use the repository's SHA-256 digest rather than a 32-bit
  hash, and persisted vector bytes are written explicitly little-endian.
