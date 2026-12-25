/**
 * A run as one self-contained value: every row the engine needs to continue a
 * run tree on another database, and the files its finished steps produced.
 *
 * Reading is deterministic. A departed run's rows cannot change, so exporting
 * it twice yields the same bytes and the same digest; a lost transfer is
 * repaired by sending it again.
 */
import { ArtifactStore } from "@smthrs/artifacts"
import { digestSync, syncCrypto } from "@smthrs/crypto"
import * as Dialect from "@smthrs/database/Dialect"
import { StepBoundary } from "@smthrs/engine-store"
import { JournalEvent } from "@smthrs/journal"
import { RunStore } from "@smthrs/run-store"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type { SqlClient } from "effect/sql/SqlClient"
import { refuse } from "./HandoffError.ts"

export const format = "smithers.run-capsule/1"

/** Largest capsule accepted or produced, in UTF-8 bytes. */
export const maximumBytes = 256 * 1024 * 1024

interface Table {
  readonly name: string
  /** The column naming the run. */
  readonly run: string
  readonly order: string
  /** Also holds the run's companion journal stream, under a derived id. */
  readonly streams?: true
}

/** What travels, parents before the rows that reference them. */
export const carried: ReadonlyArray<Table> = [
  { name: "flows_runs", run: "run_id", order: "created_at_ms, run_id" },
  { name: "flows_run_parents", run: "child_id", order: "child_id, parent_id" },
  { name: "flows_attempts", run: "run_id", order: "run_id, step_key_digest, attempt" },
  { name: "flows_deferred_completions", run: "execution_id", order: "execution_id, flow_name, deferred_name" },
  { name: "flows_clock_deadlines", run: "execution_id", order: "execution_id, flow_name, clock_name" },
  { name: "flows_journal_events", run: "run_id", order: "run_id, seq", streams: true },
  { name: "flows_journal_checkpoints", run: "run_id", order: "run_id, seq", streams: true },
  { name: "flows_journal_dedup", run: "run_id", order: "run_id, source_id, source_seq", streams: true },
  { name: "flows_journal_generations", run: "run_id", order: "run_id", streams: true }
]

/**
 * Run-scoped rows that stay behind on purpose: leases and change revisions
 * belong to a database, cache rows are rebuilt from the attempts that travel.
 */
const left: ReadonlySet<string> = new Set([
  "flows_consensus_leases",
  "flows_run_changes",
  "flows_step_cache_recorded",
  "flows_run_handoffs",
  "flows_run_departing"
])

const runColumns: ReadonlySet<string> = new Set(["run_id", "execution_id", "child_run_id", "parent_run_id"])
/** Filled in by each database for itself. PostgreSQL spells SQLite's implicit `rowid` as a column. */
const derived: ReadonlySet<string> = new Set(["execution_flow", "execution_lineage", "rowid"])

const Cell = Schema.Union([Schema.String, Schema.Number, Schema.Null])
export type Cell = typeof Cell.Type
const Name = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]*$/))
export const Capsule = Schema.Struct({
  format: Schema.Literal(format),
  runId: Schema.NonEmptyString,
  /** How many times this run has moved, this move included. */
  hop: Schema.Int.check(Schema.isGreaterThan(0)),
  /** The one database that may take it. */
  to: Schema.NonEmptyString,
  tables: Schema.Array(Schema.Struct({
    name: Schema.Literals(carried.map((table) => table.name)),
    columns: Schema.Array(Name),
    rows: Schema.Array(Schema.Array(Cell))
  })),
  files: Schema.Array(Schema.Struct({ digest: ArtifactStore.Digest, base64: Schema.String }))
})
export type Capsule = typeof Capsule.Type

export type Record_ = { readonly [column: string]: Cell }

const chunks = <A>(values: ReadonlyArray<A>, size: number): ReadonlyArray<ReadonlyArray<A>> =>
  Array.from({ length: Math.ceil(values.length / size) }, (_, index) => values.slice(index * size, (index + 1) * size))

/** The ids a run's rows are filed under: itself and its companion stream. */
export const streamsOf = (runIds: ReadonlyArray<string>): ReadonlyArray<string> =>
  runIds.flatMap((runId) => [runId, JournalEvent.companionRunId(RunStore.companionStream, runId)])

/** Every run of the tree under `runId`: spawned children and all rounds of a lineage, parents first. */
export const tree = (sql: SqlClient, runId: string) =>
  Effect.gen(function*() {
    const found = new Set<string>()
    let frontier: ReadonlyArray<string> = [runId]
    while (frontier.length > 0) {
      const next: Array<string> = []
      for (const ids of chunks(frontier, 400)) {
        const rows = yield* sql<{ readonly id: string }>`
          SELECT run_id AS id FROM flows_runs WHERE ${sql.in("run_id", ids)}
          UNION SELECT run_id AS id FROM flows_runs WHERE ${sql.in("parent_run_id", ids)}
          UNION SELECT child_id AS id FROM flows_run_parents WHERE ${sql.in("parent_id", ids)}
          UNION SELECT run_id AS id FROM flows_runs WHERE lineage_id IN
            (SELECT lineage_id FROM flows_runs WHERE ${sql.in("run_id", ids)} AND lineage_id IS NOT NULL)`
        for (const { id } of rows) {
          if (found.has(id)) continue
          found.add(id)
          next.push(id)
        }
      }
      frontier = next
    }
    if (found.size === 0) return yield* Effect.fail(refuse("not_found", `no run ${runId}`))
    const ids = [...found]
    for (const some of chunks(ids, 400)) {
      const parents = yield* sql<{ readonly id: string }>`
        SELECT parent_run_id AS id FROM flows_runs WHERE ${sql.in("run_id", some)} AND parent_run_id IS NOT NULL
        UNION SELECT parent_id AS id FROM flows_run_parents WHERE ${sql.in("child_id", some)}`
      const outside = parents.find(({ id }) => !found.has(id))
      if (outside !== undefined) {
        return yield* Effect.fail(refuse("not_root", `${runId} belongs to ${outside.id}; move that run instead`))
      }
    }
    return ids
  })

/** Refuses a tree with rows this format would silently lose. */
export const assertCarried = (sql: SqlClient, runIds: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    const known = new Set([...carried.map((table) => table.name), ...left])
    for (const { name } of yield* Dialect.tables(sql)) {
      if (known.has(name)) continue
      for (const column of yield* Dialect.columns(sql, name)) {
        if (!runColumns.has(column.name)) continue
        for (const ids of chunks(runIds, 400)) {
          const [row] = yield* sql`SELECT 1 AS found FROM ${sql(name)} WHERE ${sql.in(column.name, ids)} LIMIT 1`
          if (row !== undefined) {
            return yield* Effect.fail(refuse("unsupported_state", `the run has state in ${name}, which a capsule does not carry`))
          }
        }
      }
    }
  })

const integerColumn = /(^|_)(ms|seq|attempt|ordinal|generation)$/

/** One scalar as both backends agree to spell it. */
const cell = (column: string, value: unknown): Cell => {
  if (value === null || value === undefined) return null
  if (typeof value === "bigint" || (typeof value === "string" && integerColumn.test(column))) return Number(value)
  return typeof value === "number" ? value : String(value)
}

const Boundary = Schema.fromJsonString(Schema.Struct({ boundary: StepBoundary.BoundaryEvidence }))

/** Digests of the files finished steps stored outside their own rows. */
const fileDigests = (attempts: ReadonlyArray<Record_>): ReadonlyArray<string> => {
  const digests = new Set<string>()
  for (const attempt of attempts) {
    const meta = Schema.decodeUnknownOption(Boundary)(attempt["meta_json"])
    if (Option.isSome(meta)) StepBoundary.referencedDigests(meta.value.boundary).forEach((digest) => digests.add(digest))
    // A checkpoint is opaque to the engine, so anything digest-shaped in it may be a file.
    for (const [digest] of String(attempt["checkpoint_json"] ?? "").matchAll(/\b[0-9a-f]{64}\b/g)) digests.add(digest)
  }
  return [...digests].sort()
}

/**
 * Reads the tree. `overlay` replaces columns of a run row: a departed row's
 * parked state is kept beside it, and the capsule carries what it was.
 */
export const read = (
  sql: SqlClient,
  options: {
    readonly runId: string
    readonly hop: number
    readonly to: string
    readonly runIds: ReadonlyArray<string>
    readonly overlay: ReadonlyMap<string, Record_>
  }
) =>
  Effect.gen(function*() {
    const tables: Array<Capsule["tables"][number]> = []
    let attempts: ReadonlyArray<Record_> = []
    for (const table of carried) {
      const columns = (yield* Dialect.columns(sql, table.name)).map((column) => column.name)
        .filter((name) => !derived.has(name)).sort()
      const records: Array<Record_> = []
      if (columns.length > 0) {
        const ids = table.streams ? streamsOf(options.runIds) : options.runIds
        for (const some of chunks([...ids].sort(), 400)) {
          const rows = yield* sql<Record<string, unknown>>`SELECT * FROM ${sql(table.name)}
            WHERE ${sql.in(table.run, some)} ORDER BY ${sql.literal(table.order)}`
          for (const row of rows) {
            const record = Object.fromEntries(columns.map((column) => [column, cell(column, row[column])]))
            records.push(table.name === "flows_runs" ? { ...record, ...options.overlay.get(String(row["run_id"])) } : record)
          }
        }
      }
      if (table.name === "flows_attempts") attempts = records
      if (records.length === 0) continue
      tables.push({ name: table.name, columns, rows: records.map((record) => columns.map((column) => record[column] ?? null)) })
    }
    const wanted = fileDigests(attempts)
    const files: Array<Capsule["files"][number]> = []
    if (wanted.length > 0) {
      const store = yield* Effect.serviceOption(ArtifactStore.ArtifactStore)
      if (Option.isNone(store)) {
        return yield* Effect.fail(refuse("artifacts_unavailable", "the run references stored files; provide its ArtifactStore"))
      }
      for (const digest of wanted) {
        const bytes = yield* store.value.get(digest).pipe(
          Effect.provideService(Digest.Digest, syncCrypto),
          Effect.mapError((cause) => refuse("artifacts_unavailable", `file ${digest} could not be read`, cause))
        )
        files.push({ digest: digest as ArtifactStore.Digest, base64: Base64.encode(bytes) })
      }
    }
    return { format, runId: options.runId, hop: options.hop, to: options.to, tables, files } satisfies Capsule
  })

const bytesOf = (text: string): number => new TextEncoder().encode(text).byteLength

/** The capsule's bytes and their digest. */
export const encode = (capsule: Capsule) =>
  Effect.gen(function*() {
    const text = JSON.stringify(capsule)
    const bytes = bytesOf(text)
    if (bytes > maximumBytes) {
      return yield* Effect.fail(refuse("invalid_capsule", `the run is larger than ${maximumBytes} bytes`))
    }
    return { text, bytes, digest: digestSync(text) as string }
  })

const decodeCapsule = Schema.decodeUnknownEffect(Schema.fromJsonString(Capsule))

/** The run rows of a capsule. */
export const recordsOf = (capsule: Capsule, name: string): ReadonlyArray<Record_> => {
  const table = capsule.tables.find((candidate) => candidate.name === name)
  return table === undefined
    ? []
    : table.rows.map((row) => Object.fromEntries(table.columns.map((column, index) => [column, row[index] ?? null])))
}

/** Decodes received text, and refuses one that writes rows for any run but its own. */
export const decode = (text: string, expected?: string) =>
  Effect.gen(function*() {
    if (bytesOf(text) > maximumBytes) return yield* Effect.fail(refuse("invalid_capsule", "capsule too large"))
    const digest: string = digestSync(text)
    if (expected !== undefined && digest !== expected) {
      return yield* Effect.fail(refuse("invalid_capsule", `capsule digest is ${digest}, not ${expected}`))
    }
    const capsule = yield* decodeCapsule(text).pipe(
      Effect.mapError((cause) => refuse("invalid_capsule", "not a run capsule", cause))
    )
    const runIds = recordsOf(capsule, "flows_runs").map((row) => String(row["run_id"]))
    const own = new Set(streamsOf(runIds))
    const foreign = capsule.tables.some((table) => {
      const spec = carried.find((candidate) => candidate.name === table.name)!
      const at = table.columns.indexOf(spec.run)
      return at < 0 || new Set(table.columns).size !== table.columns.length ||
        table.rows.some((row) => row.length !== table.columns.length || !own.has(String(row[at])))
    })
    if (foreign || !runIds.includes(capsule.runId)) {
      return yield* Effect.fail(refuse("invalid_capsule", "the capsule holds rows of another run"))
    }
    return { capsule, digest, runIds }
  })

/** Inserts every row, in batches one statement carries. */
export const write = (sql: SqlClient, capsule: Capsule) =>
  Effect.gen(function*() {
    for (const spec of carried) {
      const table = capsule.tables.find((candidate) => candidate.name === spec.name)
      if (table === undefined) continue
      const columns = new Set((yield* Dialect.columns(sql, spec.name)).map((column) => column.name))
      const missing = table.columns.find((column) => !columns.has(column))
      if (missing !== undefined) {
        return yield* Effect.fail(refuse("schema_mismatch", `${spec.name}.${missing} does not exist here; upgrade this host first`))
      }
      const records = recordsOf(capsule, spec.name)
      const ordered = spec.name === "flows_runs" ? parentsFirst(records) : records
      for (const some of chunks(ordered, Math.max(1, Math.floor(900 / table.columns.length)))) {
        yield* sql`INSERT INTO ${sql(spec.name)} ${sql.insert(some as unknown as readonly [Record<string, unknown>])}`
      }
    }
  })

/** A run row references its parent row, so the parent is written first. */
const parentsFirst = (rows: ReadonlyArray<Record_>): ReadonlyArray<Record_> => {
  const byId = new Map(rows.map((row) => [row["run_id"], row]))
  const placed = new Set<Cell>()
  const ordered: Array<Record_> = []
  for (const row of rows) {
    const chain: Array<Record_> = []
    let at: Record_ | undefined = row
    while (at !== undefined && !placed.has(at["run_id"]!)) {
      placed.add(at["run_id"]!)
      chain.push(at)
      at = byId.get(at["parent_run_id"] ?? null)
    }
    ordered.push(...chain.reverse())
  }
  return ordered
}
