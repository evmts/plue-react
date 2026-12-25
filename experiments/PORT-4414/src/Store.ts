/**
 * The tree in the engine's own SQLite database: one row per path per lifetime.
 * A row is live from commit `born` until commit `died`, so the current tree and
 * every earlier one are the same table, and rewinding copies no file.
 */
import { RunStore } from "@smthrs/run-store"
import type { Action } from "@smthrs/flow"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import type { SqlClient } from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"
import { type Content, type Node, nameOf, parentOf, sizeOf, type Snapshot } from "./Draft.ts"
import { type Kind, VolumeError } from "./Volume.ts"

/** The `died` of a row nothing has replaced: `Number.MAX_SAFE_INTEGER`. */
const LIVE = Number.MAX_SAFE_INTEGER
/** Bytes per stored chunk, so a range read never loads a whole large file. */
const CHUNK = 256 * 1024
/** Chunk ids are `blob * CHUNKS + index`; a file holds at most 4 GiB. */
const CHUNKS = 16384

/** Another commit changed something this draft read or wrote. */
export class Conflict {
  readonly _tag = "WorkspaceConflict"
  readonly path: string
  constructor(path: string) {
    this.path = path
  }
}

/** The engine attempt that made this draft no longer owns its run, so it may change nothing. */
export class Fenced {
  readonly _tag = "WorkspaceFenced"
}

export type Change = readonly ["create" | "update" | "remove", string]

/** One commit: what a step did to the tree, and what it returned. */
export interface Commit {
  readonly seq: number
  readonly key: string
  readonly label: string
  readonly at: number
  readonly result: string
  readonly changes: ReadonlyArray<Change>
}

interface Row {
  readonly name: string
  readonly kind: Kind
  readonly mode: number
  readonly mtime: number
  readonly size: number
  readonly blob: number
  readonly target: string
  readonly born: number
}

export interface Receipt {
  readonly key: string
  readonly label: string
  readonly result: string
}

export interface Store {
  readonly head: Effect.Effect<number, SqlError>
  /** The tree as commit `seq` left it. Ask {@link Store.kept} first: a pruned tree would read as one with holes. */
  readonly at: (seq: number) => Snapshot<SqlError>
  /** Whether commit `seq` happened and its tree was not pruned. */
  readonly kept: (seq: number) => Effect.Effect<boolean, SqlError>
  readonly receipt: (key: string) => Effect.Effect<Commit | undefined, SqlError>
  /** The commits after `seq`, oldest first. */
  readonly since: (seq: number, limit: number) => Effect.Effect<ReadonlyArray<Commit>, SqlError>
  readonly commit: (
    draft: {
      readonly base: number
      readonly changes: ReadonlyMap<string, Node | undefined>
      readonly observed: ReadonlyMap<string, number | undefined>
    },
    receipt: Receipt,
    fence?: Action.Fence
  ) => Effect.Effect<Commit, SqlError | Conflict | Fenced>
  /** Commits the changes that turn the current tree back into the one commit `seq` left; `ESTALE` when that was pruned. */
  readonly rewind: (seq: number, receipt: Receipt) => Effect.Effect<Commit, SqlError | Conflict | Fenced | VolumeError>
  /** Forgets every tree before commit `seq`, and the bytes only they held. */
  readonly prune: (seq: number) => Effect.Effect<void, SqlError>
}

const join = (parent: string, name: string): string => parent === "/" ? `/${name}` : `${parent}/${name}`
const nodeOf = (row: Row): Node => ({
  kind: row.kind,
  mode: row.mode,
  mtime: row.mtime,
  content: row.blob === 0 ? { bytes: new Uint8Array(0) } : { blob: row.blob, size: row.size },
  target: row.target
})

const batches = <A>(items: ReadonlyArray<A>, size: number): Array<ReadonlyArray<A>> =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size))

/** Creates the tables beside the engine's own, once, and opens the store. */
export const make = (sql: SqlClient): Effect.Effect<Store, SqlError> =>
  Effect.gen(function*() {
    yield* sql.withTransaction(Effect.gen(function*() {
      yield* sql`CREATE TABLE IF NOT EXISTS workspace_nodes (
        id INTEGER PRIMARY KEY, parent TEXT NOT NULL, name TEXT NOT NULL, born INTEGER NOT NULL, died INTEGER NOT NULL,
        kind TEXT NOT NULL, mode INTEGER NOT NULL, mtime INTEGER NOT NULL, size INTEGER NOT NULL, blob INTEGER NOT NULL,
        target TEXT NOT NULL)`
      yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS workspace_live ON workspace_nodes (parent, name)
        WHERE died = 9007199254740991`
      yield* sql`CREATE INDEX IF NOT EXISTS workspace_past ON workspace_nodes (parent, name, died)
        WHERE died < 9007199254740991`
      yield* sql`CREATE TABLE IF NOT EXISTS workspace_chunks (id INTEGER PRIMARY KEY, bytes BLOB NOT NULL)`
      yield* sql`CREATE TABLE IF NOT EXISTS workspace_commits (
        seq INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, label TEXT NOT NULL, at INTEGER NOT NULL,
        result TEXT NOT NULL, changes TEXT NOT NULL, pruned INTEGER NOT NULL DEFAULT 0)`
    }))

    const head = Effect.map(
      sql<{ seq: number }>`SELECT coalesce(max(seq), 0) AS seq FROM workspace_commits`,
      (rows) => rows[0]!.seq
    )
    const live = (path: string) =>
      Effect.map(
        sql<Row>`SELECT name, kind, mode, mtime, size, blob, target, born FROM workspace_nodes
          WHERE died = 9007199254740991 AND parent = ${parentOf(path)} AND name = ${nameOf(path)}`,
        (rows) => rows[0]
      )

    const at = (seq: number): Snapshot<SqlError> => ({
      lookup: (path) =>
        Effect.gen(function*() {
          let row = yield* live(path)
          if (row === undefined || row.born > seq) {
            row = (yield* sql<Row>`SELECT name, kind, mode, mtime, size, blob, target, born FROM workspace_nodes
              WHERE died < 9007199254740991 AND parent = ${parentOf(path)} AND name = ${nameOf(path)}
                AND died > ${seq} AND born <= ${seq}`)[0]
          }
          return row === undefined ? undefined : { node: nodeOf(row), version: row.born }
        }),
      list: (path) =>
        sql<{ name: string; kind: Kind }>`SELECT name, kind FROM workspace_nodes
            WHERE died = 9007199254740991 AND parent = ${path} AND born <= ${seq}
          UNION ALL SELECT name, kind FROM workspace_nodes
            WHERE died < 9007199254740991 AND parent = ${path} AND died > ${seq} AND born <= ${seq}`,
      read: (blob, offset, length) =>
        Effect.gen(function*() {
          const first = Math.floor(offset / CHUNK)
          const last = Math.floor((offset + length - 1) / CHUNK)
          const out = new Uint8Array(length)
          for (let index = first; index <= last; index++) {
            const from = Math.max(0, offset - index * CHUNK)
            const until = Math.min(CHUNK, offset + length - index * CHUNK)
            const rows = yield* sql<{ bytes: Uint8Array }>`SELECT substr(bytes, ${from + 1}, ${until - from}) AS bytes
              FROM workspace_chunks WHERE id = ${blob * CHUNKS + index}`
            if (rows[0]?.bytes.length !== until - from) return yield* Effect.die(new Error(`blob ${blob} is damaged`))
            out.set(rows[0].bytes, index * CHUNK + from - offset)
          }
          return out
        })
    })

    const commitOf = (row: Omit<Commit, "changes"> & { readonly changes: string }): Commit => ({
      ...row,
      changes: JSON.parse(row.changes)
    })

    const commit: Store["commit"] = (draft, receipt, fence) =>
      sql.withTransaction(Effect.gen(function*() {
        if (fence !== undefined && (yield* sql`SELECT 1 WHERE ${RunStore.owned(sql, fence)}`).length === 0) {
          return yield* Effect.fail(new Fenced())
        }
        const current = yield* head
        // First committer wins: whatever this draft looked at must still be what it saw.
        if (current > draft.base) {
          for (const [path, version] of draft.observed) {
            if ((yield* live(path))?.born !== version) return yield* Effect.fail(new Conflict(path))
          }
        }
        const seq = current + 1
        const now = yield* Clock.currentTimeMillis
        const removed = Array.from(draft.changes.keys())
        for (const paths of batches(removed, 100)) {
          yield* sql`UPDATE workspace_nodes SET died = ${seq} WHERE died = 9007199254740991 AND ${
            sql.or(paths.map((path) => sql`(parent = ${parentOf(path)} AND name = ${nameOf(path)})`))
          }`
        }
        let blob = Math.floor(
          (yield* sql<{ id: number }>`SELECT coalesce(max(id), 0) AS id FROM workspace_chunks`)[0]!.id / CHUNKS
        )
        const stored = new Map<Uint8Array, number>()
        const store = (content: Content) =>
          Effect.gen(function*() {
            if ("blob" in content) return content.blob
            if (content.bytes.length === 0) return 0
            const known = stored.get(content.bytes)
            if (known !== undefined) return known
            stored.set(content.bytes, ++blob)
            for (let index = 0; index * CHUNK < content.bytes.length; index++) {
              yield* sql`INSERT INTO workspace_chunks (id, bytes) VALUES (${blob * CHUNKS + index}, ${
                content.bytes.subarray(index * CHUNK, (index + 1) * CHUNK)
              })`
            }
            return blob
          })
        const rows: Array<Record<string, unknown>> = []
        for (const [path, node] of draft.changes) {
          if (node === undefined) continue
          rows.push({
            parent: parentOf(path),
            name: nameOf(path),
            born: seq,
            died: LIVE,
            kind: node.kind,
            mode: node.mode,
            mtime: node.mtime,
            size: sizeOf(node.content),
            blob: yield* store(node.content),
            target: node.target
          })
        }
        for (const some of batches(rows, 50)) yield* sql`INSERT INTO workspace_nodes ${sql.insert(some as never)}`
        // A directory another commit filled while this draft removed it would leave files with no parent.
        for (const [path, node] of draft.changes) {
          if (node !== undefined) continue
          const orphans = yield* sql`SELECT 1 FROM workspace_nodes WHERE died = 9007199254740991 AND parent = ${path} LIMIT 1`
          if (orphans.length > 0) return yield* Effect.fail(new Conflict(path))
        }
        const changes = Array.from(draft.changes).flatMap(([path, node]): Array<Change> => {
          const existed = draft.observed.get(path) !== undefined
          return node === undefined ? (existed ? [["remove", path]] : []) : [[existed ? "update" : "create", path]]
        })
        yield* sql`INSERT INTO workspace_commits ${
          sql.insert({ seq, ...receipt, at: now, changes: JSON.stringify(changes) } as never)
        }`
        return { seq, ...receipt, at: now, changes }
      }))

    const kept: Store["kept"] = (seq) =>
      Effect.map(
        sql<{ head: number; floor: number }>`SELECT coalesce(max(seq), 0) AS head,
          coalesce(max(CASE WHEN pruned = 1 THEN seq END), 0) AS floor FROM workspace_commits`,
        ([row]) => seq <= row!.head && (row!.floor === 0 || seq > row!.floor)
      )

    return {
      head,
      at,
      kept,
      receipt: (key) =>
        Effect.map(
          sql<any>`SELECT seq, key, label, at, result, changes FROM workspace_commits WHERE key = ${key}`,
          (rows) => rows[0] === undefined ? undefined : commitOf(rows[0])
        ),
      since: (seq, limit) =>
        Effect.map(
          sql<any>`SELECT seq, key, label, at, result, changes FROM workspace_commits
            WHERE seq > ${seq} ORDER BY seq LIMIT ${limit}`,
          (rows) => rows.map(commitOf)
        ),
      commit,
      rewind: (seq, receipt) =>
        sql.withTransaction(Effect.gen(function*() {
          if (!(yield* kept(seq))) return yield* Effect.fail(new VolumeError("ESTALE", `commit ${seq}`))
          const changes = new Map<string, Node | undefined>()
          const observed = new Map<string, number | undefined>()
          const newer = yield* sql<Row & { parent: string }>`SELECT parent, name, born FROM workspace_nodes
            WHERE died = 9007199254740991 AND born > ${seq}`
          for (const { born, name, parent } of newer) {
            changes.set(join(parent, name), undefined)
            observed.set(join(parent, name), born)
          }
          const lost = yield* sql<Row & { parent: string }>`SELECT parent, name, kind, mode, mtime, size, blob, target, born
            FROM workspace_nodes WHERE died < 9007199254740991 AND died > ${seq} AND born <= ${seq}`
          for (const row of lost) changes.set(join(row.parent, row.name), nodeOf(row))
          return yield* commit({ base: yield* head, changes, observed }, receipt)
        })),
      prune: (seq) =>
        sql.withTransaction(Effect.gen(function*() {
          yield* sql`UPDATE workspace_commits SET pruned = 1 WHERE seq < ${seq}`
          yield* sql`DELETE FROM workspace_nodes WHERE died <= ${seq}`
          yield* sql`DELETE FROM workspace_chunks WHERE id / ${CHUNKS} NOT IN (SELECT blob FROM workspace_nodes)`
        }))
    }
  })
