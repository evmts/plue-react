/**
 * The best the current design can do: the same answers read from the engine's
 * own rows with plain SQL, with every index that helps.
 *
 * It stores nothing of its own. The engine's tables gain three expression
 * indexes, so no full read parses a run's state. A process reads every failed
 * run once and then, through the engine's change feed, only the runs that
 * changed; `explain` reads every settled run. The host must name its facets as
 * JSON paths in advance, because each one is a column of an index.
 */

import * as Dialect from "@smthrs/database/Dialect"
import * as DatabaseMigrations from "@smthrs/database/Migrations"
import { RunChangeFeed } from "@smthrs/engine-store"
import * as Effect from "effect/Effect"
import * as SqlClient from "effect/sql/SqlClient"
import { causeIdOf, goodRun } from "./CauseIndex.ts"
import * as Failure from "./Failure.ts"
import * as Fingerprint from "./Fingerprint.ts"
import type { Cause, Explanation, OpenRun } from "./Model.ts"
import { byWeight, startedAtTop } from "./Model.ts"

/** Facet name to its path in the run's state, such as `$.payload.region`. */
export type FacetPaths = Readonly<Record<string, string>>

const extract = (path: string): string => `json_extract(state_json, '${path}')`
const of = (expression: string): string => expression.replace("state_json", "r.state_json")
const settledFacets = (paths: FacetPaths): ReadonlyArray<readonly [string, string]> => [
  ["door", extract("$.origin.door")],
  ["actor", extract("$.origin.actor")],
  ...Object.entries(paths).map(([facet, path]) => [facet, extract(path)] as const)
]

/** The indexes, SQLite only. They hold everything the reads below select. */
export const migrations = (paths: FacetPaths = {}): DatabaseMigrations.MigrationSet => ({
  namespace: "cause-indexed-sql",
  idOffset: DatabaseMigrations.idBlock * 44,
  migrations: {
    "0001_initial": Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      yield* sql.unsafe(`CREATE INDEX flows_runs_problem_idx ON flows_runs (
        ${extract("$.failure.tag")}, ${extract("$.failure.action")}, ${extract("$.failure.message")},
        finished_at_ms, run_id, execution_flow, execution_parent_id, lineage_id) WHERE status = 'failed'`)
      yield* sql.unsafe(`CREATE INDEX flows_runs_retry_of_idx ON flows_runs (${extract("$.retryFrom.source")}, run_id)
        WHERE ${extract("$.retryFrom.source")} IS NOT NULL`)
      yield* sql.unsafe(`CREATE INDEX flows_runs_settled_facets_idx ON flows_runs (
        status, ${extract("$.flowName")}, ${settledFacets(paths).map(([, expression]) => expression).join(", ")},
        run_id, execution_parent_id, lineage_id, ${extract("$.result._tag")})
        WHERE status IN ('completed', 'failed')`)
    })
  }
})

export interface Service {
  readonly causes: (options?: { readonly limit?: number }) => Effect.Effect<
    { readonly total: number; readonly causes: ReadonlyArray<Cause> },
    unknown
  >
  readonly openRuns: (causeId: string) => Effect.Effect<ReadonlyArray<OpenRun>, unknown>
  readonly explain: (causeId: string) => Effect.Effect<Explanation, unknown>
}

export const make = (
  paths: FacetPaths = {}
): Effect.Effect<Service, never, SqlClient.SqlClient | RunChangeFeed.RunChangeFeed> =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const feed = yield* RunChangeFeed.RunChangeFeed
    const query = <A extends object>(text: string, values: ReadonlyArray<string> = []) => Dialect.query<A>(sql, text, values)

    interface FailedRun extends OpenRun, Failure.Problem {}
    interface Group extends Failure.Problem {
      readonly id: string
      readonly runs: ReadonlyArray<OpenRun & { readonly open: boolean }>
    }
    interface Known {
      readonly source: string
      revision: number
      readonly failed: Map<string, FailedRun>
      /** Each retry's source, by the retry. */
      readonly retries: Map<string, string>
      groups: ReadonlyArray<Group>
    }
    let known: Known | undefined

    interface Row {
      readonly tag: string | null
      readonly action: string | null
      readonly message: string | null
      readonly cause: string | null
      readonly at_ms: number
      readonly run_id: string
      readonly flow: string
    }
    const failures = (recorded: boolean, ids?: ReadonlyArray<string>) =>
      query<Row>(
        `SELECT ${of(extract("$.failure.tag"))} AS tag, ${of(extract("$.failure.action"))} AS action,
            ${of(extract("$.failure.message"))} AS message, r.finished_at_ms AS at_ms, r.run_id, r.execution_flow AS flow,
            ${recorded ? "NULL" : of(extract("$.result.exit.cause"))} AS cause
          FROM flows_runs r ${ids === undefined ? "INDEXED BY flows_runs_problem_idx" : ""}
          WHERE r.status = 'failed' AND ${of(extract("$.failure.tag"))} IS ${recorded ? "NOT NULL" : "NULL"}
            AND ${startedAtTop} ${ids === undefined ? "" : `AND r.run_id IN (${ids.map(() => "?").join(", ")})`}`,
        ids
      )
    const retries = (ids?: ReadonlyArray<string>) =>
      query<{ run_id: string; source: string }>(
        `SELECT run_id, ${extract("$.retryFrom.source")} AS source
          FROM flows_runs ${ids === undefined ? "INDEXED BY flows_runs_retry_of_idx" : ""}
          WHERE ${extract("$.retryFrom.source")} IS NOT NULL
            ${ids === undefined ? "" : `AND run_id IN (${ids.map(() => "?").join(", ")})`}`,
        ids
      )

    const load = (into: Known, ids?: ReadonlyArray<string>) =>
      Effect.gen(function*() {
        for (const row of [...yield* failures(true, ids), ...yield* failures(false, ids)]) {
          const problem = row.tag === null
            ? Failure.problemOf(null, row.cause)
            : { action: row.action ?? "", tag: row.tag, text: Fingerprint.shapeOf(row.message ?? "") }
          into.failed.set(row.run_id, { ...problem, runId: row.run_id, flow: row.flow, atMs: row.at_ms })
        }
        for (const row of yield* retries(ids)) into.retries.set(row.run_id, row.source)
      })

    const regroup = (from: Known): ReadonlyArray<Group> => {
      const retried = new Set(from.retries.values())
      const shapes = new Map<string, Array<FailedRun>>()
      for (const run of from.failed.values()) {
        const key = JSON.stringify([run.action, run.tag, run.text])
        const found = shapes.get(key)
        if (found === undefined) shapes.set(key, [run])
        else found.push(run)
      }
      const listed = [...shapes.values()]
      return Fingerprint.consolidate(listed.map((runs) => runs[0]!)).map(({ action, members, tag, text }) => ({
        id: causeIdOf({ action, tag, text }),
        action,
        tag,
        text,
        runs: members.flatMap((member) => listed[member]!)
          .sort((left, right) => left.atMs - right.atMs || (left.runId < right.runId ? -1 : 1))
          .map(({ atMs, flow, runId }) => ({ runId, flow, atMs, open: !retried.has(runId) }))
      }))
    }

    const read = Dialect.readTransaction(sql, Effect.gen(function*() {
      const at = yield* feed.current
      if (known === undefined || known.source !== at.source || known.revision > at.revision) {
        const fresh: Known = { source: at.source, revision: at.revision, failed: new Map(), retries: new Map(), groups: [] }
        yield* load(fresh)
        fresh.groups = regroup(fresh)
        known = fresh
        return fresh.groups
      }
      const revision = known.revision
      while (known.revision < at.revision) {
        const page = yield* feed.changesSince({
          source: at.source,
          revision: known.revision,
          limit: RunChangeFeed.maximumPageSize
        })
        const ids = page.changes.map((change) => change.runId)
        for (const id of ids) {
          known.failed.delete(id)
          known.retries.delete(id)
        }
        if (ids.length > 0) yield* load(known, ids)
        known.revision = page.nextRevision
      }
      if (known.revision !== revision) known.groups = regroup(known)
      return known.groups
    })).pipe(Effect.onError(() => Effect.sync(() => {
      // Half a page may have been applied: read everything again next time.
      known = undefined
    })))

    const group = (causeId: string) =>
      Effect.flatMap(read, (groups) => {
        const found = groups.find((candidate) => candidate.id === causeId)
        return found === undefined ? Effect.fail(new Error(`no cause ${causeId}`)) : Effect.succeed(found)
      })

    const facets = settledFacets(paths)
    // Grouped outside a subquery SQLite may not merge (`LIMIT -1`), and with
    // the engine's generated `execution_flow` spelled out: either way round,
    // it would open every run's state.
    const flow = of(extract("$.flowName"))
    const columns = facets.map(([, expression], index) => `${of(expression)} AS f${index}`).join(", ")
    // SQLite uses a partial index only when its condition is written out.
    const names = facets.map((_, index) => `f${index}`).join(", ")
    const from = `FROM flows_runs r INDEXED BY flows_runs_settled_facets_idx
      WHERE r.status IN ('completed', 'failed') AND ${startedAtTop} AND COALESCE(${of(extract("$.result._tag"))}, '') <> 'Handoff'`
    type Counted = Readonly<Record<string, string | number | null>>
    const cells = (rows: ReadonlyArray<Counted>): ReadonlyArray<readonly [string, string, string, number]> => {
      const counted = new Map<string, number>()
      const add = (flow: unknown, facet: string, value: string, runs: number) => {
        const key = JSON.stringify([flow, facet, value])
        counted.set(key, (counted.get(key) ?? 0) + runs)
      }
      for (const row of rows) {
        const runs = Number(row["runs"])
        add(row["flow"], "", "", runs)
        facets.forEach(([facet], index) => {
          const value = row[`f${index}`]
          if (value !== null && value !== undefined) add(row["flow"], facet, String(value), runs)
          else if (index < 2) add(row["flow"], facet, "unknown", runs)
        })
      }
      return [...counted].map(([key, runs]) => [...(JSON.parse(key) as [string, string, string]), runs] as const)
    }

    return {
      causes: (options = {}) =>
        Effect.map(read, (groups) => ({
          total: groups.length,
          causes: groups.map(({ action, id, runs, tag, text }): Cause => ({
            id,
            action,
            tag,
            text,
            failed: runs.length,
            open: runs.filter((run) => run.open).length,
            firstAtMs: runs[0]!.atMs,
            lastAtMs: runs.at(-1)!.atMs
          })).sort(byWeight).slice(0, options.limit ?? 50)
        })),
      openRuns: (causeId) =>
        Effect.map(group(causeId), ({ runs }) =>
          runs.filter((run) => run.open).map(({ atMs, flow, runId }) => ({ runId, flow, atMs }))),
      explain: (causeId) =>
        Effect.gen(function*() {
          const { runs } = yield* group(causeId)
          const members = new Set(runs.map((run) => run.runId))
          const settled = yield* query<Counted>(`SELECT flow, ${names}, COUNT(*) AS runs
            FROM (SELECT ${flow} AS flow, ${columns} ${from} LIMIT -1) GROUP BY flow, ${names}`)
          const failed = yield* query<Counted>(`SELECT r.run_id, ${flow} AS flow, ${columns}, 1 AS runs ${from}
            AND r.status = 'failed'`)
          return {
            differences: Failure.differences(cells(failed.filter((row) => members.has(String(row["run_id"])))), cells(settled)),
            lastGood: yield* goodRun(sql, runs[0]!, "before"),
            nextGood: yield* goodRun(sql, runs.at(-1)!, "after")
          }
        })
    }
  })
