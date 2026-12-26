/**
 * Failed runs, kept by problem.
 *
 * The engine keeps a run by its id, so asking what is broken means opening
 * every failed run. This keeps the opposite direction, in the engine's own
 * database, from the engine's own change feed (`RunChangeFeed`): each settled
 * run adds its problem and its facets to a few counters, and takes them back
 * out if it is deleted, so an answer costs what the problems cost, not what
 * the history costs.
 *
 * It is a projection. It owns no connection, no timer, no queue, no lease and
 * no fiber; it writes only its own `flows_cause_*` tables, reads the engine's,
 * and can be thrown away and rebuilt from them. A page of the feed, the
 * counters it moved and the position reached commit in one transaction, so a
 * process killed at any moment leaves either all of a page or none of it, and
 * two processes catching up at once apply each page once.
 */

import * as Sha256 from "@smthrs/crypto/Sha256"
import * as Dialect from "@smthrs/database/Dialect"
import { DurableWriter } from "@smthrs/database/DurableWriter"
import * as DatabaseMigrations from "@smthrs/database/Migrations"
import { RunChangeFeed } from "@smthrs/engine-store"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as SqlClient from "effect/sql/SqlClient"
import * as Failure from "./Failure.ts"
import * as Fingerprint from "./Fingerprint.ts"
import type { Cause, Explanation, OpenRun } from "./Model.ts"
import { byWeight, startedAtTop } from "./Model.ts"

/** The projection's own tables, in a block no package claims. */
export const migrations: DatabaseMigrations.MigrationSet = {
  namespace: "cause-index",
  idOffset: DatabaseMigrations.idBlock * 45,
  migrations: {
    "0001_initial": Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      const integer = Dialect.integer(sql)
      yield* sql`CREATE TABLE flows_cause_cursor (
        singleton ${integer} PRIMARY KEY CHECK (singleton = 1),
        source TEXT NOT NULL,
        revision ${integer} NOT NULL,
        fold TEXT NOT NULL
      )`
      yield* sql`CREATE TABLE flows_cause_shapes (
        shape TEXT PRIMARY KEY,
        action TEXT NOT NULL,
        tag TEXT NOT NULL,
        text TEXT NOT NULL,
        failed ${integer} NOT NULL CHECK (failed >= 0),
        open ${integer} NOT NULL CHECK (open >= 0 AND open <= failed)
      )`
      yield* sql`CREATE TABLE flows_cause_runs (
        run_id TEXT PRIMARY KEY,
        flow TEXT NOT NULL,
        settled ${integer} NOT NULL,
        shape TEXT,
        at_ms ${integer} NOT NULL,
        retry_of TEXT,
        open ${integer} NOT NULL,
        facets TEXT NOT NULL
      )`
      yield* sql`CREATE INDEX flows_cause_runs_shape_idx ON flows_cause_runs (shape, at_ms, run_id) WHERE shape IS NOT NULL`
      yield* sql`CREATE INDEX flows_cause_runs_open_idx ON flows_cause_runs (shape, at_ms, run_id) WHERE open = 1`
      yield* sql`CREATE INDEX flows_cause_runs_retry_idx ON flows_cause_runs (retry_of) WHERE retry_of IS NOT NULL`
      yield* sql`CREATE TABLE flows_cause_cells (
        shape TEXT NOT NULL,
        flow TEXT NOT NULL,
        facet TEXT NOT NULL,
        value TEXT NOT NULL,
        runs ${integer} NOT NULL CHECK (runs >= 0),
        PRIMARY KEY (shape, flow, facet, value)
      )`
    })
  }
}

/** Why the index could not answer. */
export class CauseIndexError extends Schema.TaggedError<CauseIndexError>()("CauseIndexError", {
  code: Schema.Literals(["unknown_cause", "invalid_options", "storage_failed"]),
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown)
}) {}

/** Where an answer stands. `behind` is how many engine revisions it has not read; `0` is current. */
export interface Position {
  readonly source: string
  readonly revision: number
  readonly behind: number
}

/** One page of problems, heaviest first. `total` counts them all. */
export interface Causes extends Position {
  readonly total: number
  readonly causes: ReadonlyArray<Cause>
}

export interface Service {
  /** Reads one page of the engine's change feed. Returns the position reached. */
  readonly catchUp: Effect.Effect<Position, CauseIndexError>
  /**
   * The problems, most runs waiting to be resumed first. Catches up first, by
   * at most `pages` feed pages (default: until current).
   */
  readonly causes: (
    options?: { readonly limit?: number; readonly pages?: number }
  ) => Effect.Effect<Causes, CauseIndexError>
  /** The runs of a problem that nobody has retried, oldest first, as of the last catch-up. */
  readonly openRuns: (
    causeId: string,
    options?: { readonly after?: OpenRun; readonly limit?: number }
  ) => Effect.Effect<ReadonlyArray<OpenRun>, CauseIndexError>
  /** What the problem's runs have in common that other runs of the same flows do not, as of the last catch-up. */
  readonly explain: (causeId: string) => Effect.Effect<Explanation, CauseIndexError>
}

export class CauseIndex extends Context.Service<CauseIndex, Service>()("experiments/PORT-4418/CauseIndex") {}

/** Feed changes read per transaction: the engine's writers wait for no more than this. */
export const defaultPage = 250

export interface Options {
  readonly facets?: Failure.Facets | undefined
  /** Feed changes per transaction, 1 to 1,000. */
  readonly page?: number | undefined
}

/** The tables' layout. Raised with the migration. */
const layout = "1"

const everyRun = ""
const shapeIdOf = (problem: Failure.Problem): string =>
  Sha256.digestSync(JSON.stringify([problem.action, problem.tag, problem.text])).slice(0, 24)

/** A problem's public id, from the text a person reads for it. */
export const causeIdOf = (group: Failure.Problem): string => shapeIdOf(group).slice(0, 12)

/** What one run adds to the counters. */
interface Entry {
  readonly flow: string
  readonly settled: number
  readonly shape: string | null
  readonly atMs: number
  readonly retryOf: string | null
  readonly facets: string
}

interface EntryRow {
  readonly run_id: string
  readonly flow: string
  readonly settled: number
  readonly shape: string | null
  readonly at_ms: number
  readonly retry_of: string | null
  readonly open: number
  readonly facets: string
}

const sameEntry = (row: EntryRow, entry: Entry): boolean =>
  row.flow === entry.flow && Number(row.settled) === entry.settled && row.shape === entry.shape &&
  Number(row.at_ms) === entry.atMs && row.retry_of === entry.retryOf && row.facets === entry.facets

const placeholders = (count: number): string => Array.from({ length: count }, () => "?").join(", ")
const tuples = (rows: number, columns: number): string =>
  Array.from({ length: rows }, () => `(${placeholders(columns)})`).join(", ")

const storage = (message: string) => (cause: unknown): CauseIndexError =>
  cause instanceof CauseIndexError ? cause : new CauseIndexError({ code: "storage_failed", message, cause })

export const make = (
  options: Options = {}
): Effect.Effect<Service, CauseIndexError, DurableWriter | SqlClient.SqlClient | RunChangeFeed.RunChangeFeed> =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const writer = yield* DurableWriter
    const feed = yield* RunChangeFeed.RunChangeFeed
    const page = options.page ?? defaultPage
    if (!Number.isInteger(page) || page < 1 || page > RunChangeFeed.maximumPageSize) {
      return yield* new CauseIndexError({ code: "invalid_options", message: "page must be 1 to 1,000" })
    }
    const fold = [layout, Fingerprint.version, options.facets?.version ?? ""].join("/")
    const query = <A extends object>(text: string, values: ReadonlyArray<string | number | null> = []) =>
      Dialect.query<A>(sql, text, values)
    const json = (path: string): string =>
      Dialect.isPostgres(sql)
        ? `(r.state_json::jsonb #>> '{${path.replace(/^\$\./, "").split(".").join(",")}}')`
        : `json_extract(r.state_json, '${path}')`

    // State JSON is read only for the members that decide an entry, and the
    // payload and raw cause only when they are needed.
    const readRuns = `SELECT r.run_id, r.status, r.execution_flow AS flow, r.finished_at_ms, r.created_at_ms,
        ${json("$.retryFrom.source")} AS retry_of,
        CASE WHEN r.status IN ('completed', 'failed') AND ${startedAtTop}
          AND COALESCE(${json("$.result._tag")}, '') <> 'Handoff' THEN 1 ELSE 0 END AS settled,
        CASE WHEN r.status = 'failed' THEN ${json("$.failure")} END AS failure,
        CASE WHEN r.status = 'failed' AND ${json("$.failure.tag")} IS NULL
          THEN ${json("$.result.exit.cause")} END AS cause,
        ${json("$.origin")} AS origin,
        ${options.facets === undefined ? "NULL" : `CASE WHEN r.status IN ('completed', 'failed') THEN ${json("$.payload")} END`} AS payload
      FROM flows_runs r WHERE r.run_id IN `

    interface RunRow {
      readonly run_id: string
      readonly status: string
      readonly flow: string | null
      readonly finished_at_ms: number | null
      readonly created_at_ms: number
      readonly retry_of: string | null
      readonly settled: number
      readonly failure: string | null
      readonly cause: string | null
      readonly origin: string | null
      readonly payload: string | null
    }

    const entryOf = (row: RunRow, problems: Map<string, Failure.Problem>): Entry | undefined => {
      const settled = Number(row.settled)
      if (settled === 0 && row.retry_of === null) return undefined
      const flow = row.flow ?? ""
      let shape: string | null = null
      if (settled === 1 && row.status === "failed") {
        const problem = Failure.problemOf(row.failure, row.cause)
        shape = shapeIdOf(problem)
        problems.set(shape, problem)
      }
      return {
        flow,
        settled,
        shape,
        atMs: Number(row.finished_at_ms ?? row.created_at_ms),
        retryOf: row.retry_of,
        facets: settled === 0
          ? "[]"
          : JSON.stringify(Failure.facetsOf(options.facets, flow, row.origin, row.payload))
      }
    }

    /** Applies the runs `ids` names as they are now. Applying a run again changes nothing. */
    const apply = (ids: ReadonlyArray<string>, deleted: ReadonlySet<string>) =>
      Effect.gen(function*() {
        if (ids.length === 0) return
        const present = ids.filter((id) => !deleted.has(id))
        const problems = new Map<string, Failure.Problem>()
        const entries = new Map<string, Entry>()
        if (present.length > 0) {
          for (const row of yield* query<RunRow>(`${readRuns}(${placeholders(present.length)})`, present)) {
            const entry = entryOf(row, problems)
            if (entry !== undefined) entries.set(row.run_id, entry)
          }
        }
        const kept = new Map<string, EntryRow>()
        for (
          const row of yield* query<EntryRow>(
            `SELECT run_id, flow, settled, shape, at_ms, retry_of, open, facets FROM flows_cause_runs
              WHERE run_id IN (${placeholders(ids.length)})`,
            ids
          )
        ) kept.set(row.run_id, row)

        const cells = new Map<string, number>()
        const failed = new Map<string, number>()
        const open = new Map<string, number>()
        const add = (map: Map<string, number>, key: string, by: number) => map.set(key, (map.get(key) ?? 0) + by)
        const count = (entry: { flow: string; settled: number; shape: string | null; facets: string }, by: number) => {
          if (Number(entry.settled) === 0) return
          const facets: ReadonlyArray<readonly [string, string]> = [["", ""], ...JSON.parse(entry.facets)]
          for (const shape of entry.shape === null ? [everyRun] : [everyRun, entry.shape]) {
            for (const [facet, value] of facets) add(cells, JSON.stringify([shape, entry.flow, facet, value]), by)
          }
          if (entry.shape !== null) add(failed, entry.shape, by)
        }

        const written: Array<readonly [string, Entry]> = []
        const removed: Array<string> = []
        /** Failed runs whose retries may have appeared or gone. */
        const retried = new Set<string>()
        for (const id of ids) {
          const before = kept.get(id)
          const after = entries.get(id)
          if (before === undefined ? after === undefined : after !== undefined && sameEntry(before, after)) continue
          if (before !== undefined) {
            count(before, -1)
            if (Number(before.open) === 1) add(open, before.shape!, -1)
            if (before.retry_of !== null) retried.add(before.retry_of)
          }
          if (after === undefined) {
            removed.push(id)
            continue
          }
          count(after, 1)
          written.push([id, after])
          if (after.shape !== null) retried.add(id)
          if (after.retryOf !== null) retried.add(after.retryOf)
        }
        if (written.length === 0 && removed.length === 0) return

        if (removed.length > 0) {
          yield* query(`DELETE FROM flows_cause_runs WHERE run_id IN (${placeholders(removed.length)})`, removed)
        }
        if (written.length > 0) {
          yield* query(
            `INSERT INTO flows_cause_runs (run_id, flow, settled, shape, at_ms, retry_of, open, facets)
              VALUES ${tuples(written.length, 8)}
              ON CONFLICT (run_id) DO UPDATE SET flow = excluded.flow, settled = excluded.settled,
                shape = excluded.shape, at_ms = excluded.at_ms, retry_of = excluded.retry_of,
                open = excluded.open, facets = excluded.facets`,
            written.flatMap(([id, e]) => [id, e.flow, e.settled, e.shape, e.atMs, e.retryOf, 0, e.facets])
          )
        }

        // A failed run is open while no run retries it, so its retries are
        // read after every entry of the page is in place.
        if (retried.size > 0) {
          const ask = [...retried]
          const now = yield* query<{ run_id: string; shape: string; open: number; retries: number }>(
            `SELECT c.run_id, c.shape, c.open,
                CASE WHEN EXISTS (SELECT 1 FROM flows_cause_runs n WHERE n.retry_of = c.run_id) THEN 1 ELSE 0 END AS retries
              FROM flows_cause_runs c WHERE c.shape IS NOT NULL AND c.run_id IN (${placeholders(ask.length)})`,
            ask
          )
          for (const to of [0, 1]) {
            const turned = now.filter((row) => Number(row.open) !== to && Number(row.retries) !== to)
            if (turned.length === 0) continue
            for (const row of turned) add(open, row.shape, to === 1 ? 1 : -1)
            yield* query(
              `UPDATE flows_cause_runs SET open = ? WHERE run_id IN (${placeholders(turned.length)})`,
              [to, ...turned.map((row) => row.run_id)]
            )
          }
        }

        const touched = [...new Set([...failed.keys(), ...open.keys()])]
          .map((shape) => [shape, failed.get(shape) ?? 0, open.get(shape) ?? 0] as const)
          .filter(([, by, opened]) => by !== 0 || opened !== 0)
        const known = new Map<string, { failed: number; open: number }>()
        if (touched.length > 0) {
          for (
            const row of yield* query<{ shape: string; failed: number; open: number }>(
              `SELECT shape, failed, open FROM flows_cause_shapes WHERE shape IN (${placeholders(touched.length)})`,
              touched.map(([shape]) => shape)
            )
          ) known.set(row.shape, { failed: Number(row.failed), open: Number(row.open) })
        }
        const gone: Array<string> = []
        const values: Array<string | number> = []
        for (const [shape, by, opened] of touched) {
          const before = known.get(shape) ?? { failed: 0, open: 0 }
          if (before.failed + by === 0) {
            gone.push(shape)
            continue
          }
          const problem = problems.get(shape) ?? { action: "", tag: "", text: "" }
          values.push(shape, problem.action, problem.tag, problem.text, before.failed + by, before.open + opened)
        }
        if (gone.length > 0) {
          yield* query(`DELETE FROM flows_cause_shapes WHERE shape IN (${placeholders(gone.length)})`, gone)
        }
        if (values.length > 0) {
          yield* query(
            `INSERT INTO flows_cause_shapes (shape, action, tag, text, failed, open) VALUES ${tuples(values.length / 6, 6)}
              ON CONFLICT (shape) DO UPDATE SET failed = excluded.failed, open = excluded.open`,
            values
          )
        }

        const moved = [...cells].filter(([, by]) => by !== 0)
          .map(([key, by]) => [...(JSON.parse(key) as [string, string, string, string]), by] as const)
        const grown = moved.filter(([, , , , by]) => by > 0)
        if (grown.length > 0) {
          yield* query(
            `INSERT INTO flows_cause_cells (shape, flow, facet, value, runs) VALUES ${tuples(grown.length, 5)}
              ON CONFLICT (shape, flow, facet, value) DO UPDATE SET runs = flows_cause_cells.runs + excluded.runs`,
            grown.flat()
          )
        }
        // Counts fall only when runs are deleted or change, so one at a time will do.
        for (const [shape, flow, facet, value, by] of moved) {
          if (by > 0) continue
          const cell = [shape, flow, facet, value]
          yield* query(
            `UPDATE flows_cause_cells SET runs = runs + ? WHERE shape = ? AND flow = ? AND facet = ? AND value = ?`,
            [by, ...cell]
          )
          yield* query(
            `DELETE FROM flows_cause_cells WHERE shape = ? AND flow = ? AND facet = ? AND value = ? AND runs = 0`,
            cell
          )
        }
      })

    const cursor = query<{ source: string; revision: number; fold: string }>(
      "SELECT source, revision, fold FROM flows_cause_cursor WHERE singleton = 1"
    ).pipe(Effect.map((rows) =>
      rows[0] === undefined ? undefined : { ...rows[0], revision: Number(rows[0].revision) }
    ))

    const usable = (
      at: { readonly source: string; readonly revision: number },
      reached: { readonly source: string; readonly revision: number; readonly fold: string } | undefined
    ): reached is { readonly source: string; readonly revision: number; readonly fold: string } =>
      reached !== undefined && reached.source === at.source && reached.revision <= at.revision && reached.fold === fold

    const catchUp: Service["catchUp"] = Effect.gen(function*() {
      // Being current is the common case and takes no writer's turn.
      const seen = yield* Dialect.readTransaction(sql, Effect.all([feed.current, cursor]))
      if (usable(seen[0], seen[1]) && seen[1].revision === seen[0].revision) {
        return { source: seen[0].source, revision: seen[1].revision, behind: 0 }
      }
      return yield* writer.write(Effect.gen(function*() {
        const at = yield* feed.current
        let reached = yield* cursor
        if (!usable(at, reached)) {
          for (const table of ["cursor", "shapes", "runs", "cells"]) yield* query(`DELETE FROM flows_cause_${table}`)
          reached = { source: at.source, revision: 0, fold }
          yield* query(
            "INSERT INTO flows_cause_cursor (singleton, source, revision, fold) VALUES (1, ?, 0, ?)",
            [at.source, fold]
          )
        }
        const next = yield* feed.changesSince({ source: at.source, revision: reached.revision, limit: page })
        yield* apply(
          next.changes.map((change) => change.runId),
          new Set(next.changes.filter((change) => change.deleted).map((change) => change.runId))
        )
        yield* query("UPDATE flows_cause_cursor SET revision = ? WHERE singleton = 1", [next.nextRevision])
        return { source: at.source, revision: next.nextRevision, behind: at.revision - next.nextRevision }
      }))
    }).pipe(
      Effect.mapError(storage("the cause index could not catch up with the engine")),
      Effect.withSpan("CauseIndex.catchUp")
    )

    const current = (pages = Number.POSITIVE_INFINITY) =>
      Effect.gen(function*() {
        let position = yield* catchUp
        for (let done = 1; position.behind > 0 && done < pages; done++) position = yield* catchUp
        return position
      })

    interface ShapeRow {
      readonly shape: string
      readonly action: string
      readonly tag: string
      readonly text: string
      readonly failed: number
      readonly open: number
    }
    interface Grouped extends Failure.Problem {
      readonly id: string
      readonly shapes: ReadonlyArray<string>
    }
    // Grouping depends on which shapes exist, not on their counts, so it is
    // kept until that set changes. Dropping it only costs the work again.
    let grouping: { readonly of: string; readonly groups: ReadonlyArray<Grouped> } = { of: "", groups: [] }

    const readGroups = Effect.gen(function*() {
      const rows = yield* query<ShapeRow>("SELECT shape, action, tag, text, failed, open FROM flows_cause_shapes ORDER BY shape")
      const of = rows.map((row) => row.shape).join()
      if (grouping.of !== of) {
        grouping = {
          of,
          groups: Fingerprint.consolidate(rows).map(({ action, members, tag, text }) => ({
            id: causeIdOf({ action, tag, text }),
            action,
            tag,
            text,
            shapes: members.map((member) => rows[member]!.shape)
          }))
        }
      }
      return { rows: new Map(rows.map((row) => [row.shape, row])), groups: grouping.groups }
    })

    /** When each shape was first and last seen: two index seeks a shape. */
    const spans = (shapes: ReadonlyArray<string>) =>
      Effect.gen(function*() {
        const found = new Map<string, { readonly first: number; readonly last: number }>()
        for (let from = 0; from < shapes.length; from += 1_000) {
          const some = shapes.slice(from, from + 1_000)
          const rows = yield* query<{ shape: string; first: number; last: number }>(
            `SELECT s.shape,
                (SELECT MIN(r.at_ms) FROM flows_cause_runs r WHERE r.shape = s.shape) AS first,
                (SELECT MAX(r.at_ms) FROM flows_cause_runs r WHERE r.shape = s.shape) AS last
              FROM flows_cause_shapes s WHERE s.shape IN (${placeholders(some.length)})`,
            some
          )
          for (const row of rows) found.set(row.shape, { first: Number(row.first), last: Number(row.last) })
        }
        return found
      })

    /** The first or last failure of any of `shapes`. */
    const end = (shapes: ReadonlyArray<string>, direction: "ASC" | "DESC") =>
      Effect.gen(function*() {
        let found: OpenRun | undefined
        for (const shape of shapes) {
          const [row] = yield* query<{ run_id: string; flow: string; at_ms: number }>(
            `SELECT run_id, flow, at_ms FROM flows_cause_runs WHERE shape = ?
              ORDER BY at_ms ${direction}, run_id ${direction} LIMIT 1`,
            [shape]
          )
          if (row === undefined) continue
          const run = { runId: row.run_id, flow: row.flow, atMs: Number(row.at_ms) }
          const further = found === undefined || (direction === "ASC" ? run.atMs < found.atMs : run.atMs > found.atMs) ||
            (run.atMs === found.atMs && (direction === "ASC" ? run.runId < found.runId : run.runId > found.runId))
          if (further) found = run
        }
        return found!
      })

    const causes: Service["causes"] = (request = {}) =>
      Effect.gen(function*() {
        yield* current(request.pages)
        return yield* Dialect.readTransaction(sql, Effect.gen(function*() {
          const at = yield* feed.current
          const { revision, source } = (yield* cursor)!
          const position = { source, revision, behind: at.revision - revision }
          const { groups, rows } = yield* readGroups
          const weighed = groups.map((group) => {
            let failed = 0, open = 0
            for (const shape of group.shapes) {
              failed += Number(rows.get(shape)!.failed)
              open += Number(rows.get(shape)!.open)
            }
            return { ...group, failed, open }
          }).sort(byWeight)
          const listed = weighed.slice(0, request.limit ?? 50)
          const seen = yield* spans(listed.flatMap((group) => group.shapes))
          const causes = listed.map(({ action, failed, id, open, shapes, tag, text }): Cause => {
            let firstAtMs = Number.POSITIVE_INFINITY, lastAtMs = 0
            for (const shape of shapes) {
              const span = seen.get(shape)!
              firstAtMs = Math.min(firstAtMs, span.first)
              lastAtMs = Math.max(lastAtMs, span.last)
            }
            return { id, action, tag, text, failed, open, firstAtMs, lastAtMs }
          })
          return { ...position, total: groups.length, causes }
        }))
      }).pipe(
        Effect.mapError(storage("the causes could not be read")),
        Effect.withSpan("CauseIndex.causes")
      )

    const shapesOf = (causeId: string) =>
      Effect.flatMap(readGroups, ({ groups }) => {
        const found = groups.find((group) => group.id === causeId)
        return found === undefined
          ? Effect.fail(new CauseIndexError({ code: "unknown_cause", message: `no cause ${causeId}` }))
          : Effect.succeed(found.shapes)
      })

    const openRuns: Service["openRuns"] = (causeId, request = {}) =>
      Dialect.readTransaction(sql, Effect.gen(function*() {
        const limit = request.limit ?? 200
        const after = request.after ?? { atMs: -1, runId: "" }
        const found: Array<OpenRun> = []
        for (const shape of yield* shapesOf(causeId)) {
          const rows = yield* query<{ run_id: string; flow: string; at_ms: number }>(
            `SELECT run_id, flow, at_ms FROM flows_cause_runs WHERE shape = ? AND open = 1 AND (at_ms, run_id) > (?, ?)
              ORDER BY at_ms, run_id LIMIT ${Math.max(1, Math.floor(limit))}`,
            [shape, after.atMs, after.runId]
          )
          found.push(...rows.map((row) => ({ runId: row.run_id, flow: row.flow, atMs: Number(row.at_ms) })))
        }
        return found.sort((left, right) => left.atMs - right.atMs || (left.runId < right.runId ? -1 : 1)).slice(0, limit)
      })).pipe(
        Effect.mapError(storage("the cause's runs could not be read")),
        Effect.withSpan("CauseIndex.openRuns")
      )

    const explain: Service["explain"] = (causeId) =>
      Dialect.readTransaction(sql, Effect.gen(function*() {
        const shapes = yield* shapesOf(causeId)
        type Cell = readonly [string, string, string, number]
        const problem = new Map<string, Cell>()
        for (const shape of shapes) {
          const rows = yield* query<{ flow: string; facet: string; value: string; runs: number }>(
            "SELECT flow, facet, value, runs FROM flows_cause_cells WHERE shape = ?",
            [shape]
          )
          for (const { facet, flow, runs, value } of rows) {
            const key = JSON.stringify([flow, facet, value])
            problem.set(key, [flow, facet, value, (problem.get(key)?.[3] ?? 0) + Number(runs)])
          }
        }
        const settled: Array<Cell> = []
        for (const [flow, facet, value] of problem.values()) {
          const [row] = yield* query<{ runs: number }>(
            "SELECT runs FROM flows_cause_cells WHERE shape = ? AND flow = ? AND facet = ? AND value = ?",
            [everyRun, flow, facet, value]
          )
          settled.push([flow, facet, value, Number(row!.runs)])
        }
        return {
          differences: Failure.differences([...problem.values()], settled),
          lastGood: yield* goodRun(sql, yield* end(shapes, "ASC"), "before"),
          nextGood: yield* goodRun(sql, yield* end(shapes, "DESC"), "after")
        }
      })).pipe(
        Effect.mapError(storage("the cause could not be explained")),
        Effect.withSpan("CauseIndex.explain")
      )

    return { catchUp, causes, openRuns, explain }
  })

/** The nearest completed run of a failed run's flow, by creation, through the engine's own listing index. */
export const goodRun = (sql: SqlClient.SqlClient, failure: OpenRun, side: "before" | "after") =>
  Effect.gen(function*() {
    const before = side === "before"
    const hint = Dialect.isPostgres(sql) ? "" : "INDEXED BY flows_runs_listing_3"
    const [row] = yield* Dialect.query<{ run_id: string; created_at_ms: number }>(
      sql,
      `SELECT r.run_id, r.created_at_ms FROM flows_runs r ${hint}
        WHERE r.status = 'completed' AND r.execution_flow = ?
          AND (r.created_at_ms, r.run_id) ${before ? "<" : ">"}
            (SELECT f.created_at_ms, f.run_id FROM flows_runs f WHERE f.run_id = ?)
        ORDER BY r.created_at_ms ${before ? "DESC" : "ASC"}, r.run_id ${before ? "DESC" : "ASC"} LIMIT 1`,
      [failure.flow, failure.runId]
    )
    return row === undefined ? null : { runId: row.run_id, flow: failure.flow, atMs: Number(row.created_at_ms) }
  })

export const layer = (
  options: Options = {}
): Layer.Layer<CauseIndex, CauseIndexError, DurableWriter | SqlClient.SqlClient | RunChangeFeed.RunChangeFeed> =>
  Layer.effect(CauseIndex)(make(options))
