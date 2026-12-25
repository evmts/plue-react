/**
 * A lone read of the engine's own tables names their schema in its text, so it needs no transaction to set one
 * (src/postgres/QualifiedRead.ts). Anything the rewrite can't prove safe stays framed: `qualify` answers undefined.
 */
import * as Pg from "@effect/sql-pg"
import { describe, expect, it } from "@effect/vitest"
import { Context, Effect, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import * as PostgresDatabase from "../src/postgres/PostgresDatabase.ts"
import { qualify } from "../src/postgres/QualifiedRead.ts"
import * as TestDatabase from "../src/test/TestDatabase.ts"
import * as TestSchemas from "../src/TestSchemas.ts"

describe("qualify", () => {
  it("names the schema on each engine table of a plain read", () => {
    expect(qualify(`SELECT run_id AS "runId", status FROM flows_runs WHERE run_id = $1`, "smithers_flows"))
      .toBe(`SELECT run_id AS "runId", status FROM "smithers_flows".flows_runs WHERE run_id = $1`)
    expect(qualify(`select a.x from flows_a a join flows_b b on a.id = b.id where a.s = 'running'`, "s"))
      .toBe(`select a.x from "s".flows_a a join "s".flows_b b on a.id = b.id where a.s = 'running'`)
    expect(qualify(`SELECT MAX(s) AS next FROM ( SELECT MAX(seq) AS s FROM flows_journal_events WHERE r = $1 ) t`, "s"))
      .toBe(`SELECT MAX(s) AS next FROM ( SELECT MAX(seq) AS s FROM "s".flows_journal_events WHERE r = $1 ) t`)
    expect(qualify(`SELECT flows_runs.status FROM flows_runs`, `odd"name`))
      .toBe(`SELECT "odd""name".flows_runs.status FROM "odd""name".flows_runs`)
    // A comma between a function's arguments or a select list's columns isn't a join.
    expect(qualify(`SELECT coalesce(a, b), c FROM flows_runs WHERE d IN (SELECT e FROM flows_b) ORDER BY c, a`, "s"))
      .toBe(`SELECT coalesce(a, b), c FROM "s".flows_runs WHERE d IN (SELECT e FROM "s".flows_b) ORDER BY c, a`)
  })

  it("names both memory tables in a visible-notes read without touching parameters or literals", () => {
    const query = `SELECT id FROM memory_notes notes WHERE notes.namespace_id = $1 AND NOT EXISTS (
      SELECT 1 FROM memory_note_supersedes edges JOIN memory_notes newer ON newer.id = edges.superseder_id
      WHERE edges.target_id = notes.id AND newer.status = 'accepted')`
    expect(qualify(query, "s")).toBe(
      `SELECT id FROM "s".memory_notes notes WHERE notes.namespace_id = $1 AND NOT EXISTS (
      SELECT 1 FROM "s".memory_note_supersedes edges JOIN "s".memory_notes newer ON newer.id = edges.superseder_id
      WHERE edges.target_id = notes.id AND newer.status = 'accepted')`
    )
    expect(qualify(`SELECT memory_notes.id, 'memory_notes' FROM memory_notes`, `a"b`))
      .toBe(`SELECT "a""b".memory_notes.id, 'memory_notes' FROM "a""b".memory_notes`)
  })

  it("leaves memory-prefixed columns alone outside the reserved table positions", () => {
    expect(qualify(`SELECT memory_notes FROM flows_runs`, "s")).toBe(`SELECT memory_notes FROM "s".flows_runs`)
    expect(qualify(`SELECT memory_rank FROM memory_notes`, "s")).toBe(`SELECT memory_rank FROM "s".memory_notes`)
  })

  it("leaves a literal and an alias alone", () => {
    expect(qualify(`SELECT 'flows_runs' AS "flows_label", x FROM flows_runs`, "s"))
      .toBe(`SELECT 'flows_runs' AS "flows_label", x FROM "s".flows_runs`)
    expect(qualify(`SELECT x FROM flows_runs WHERE note = 'it''s flows_runs'`, "s"))
      .toBe(`SELECT x FROM "s".flows_runs WHERE note = 'it''s flows_runs'`)
  })

  it("refuses an escape string, whose backslash-escaped quote the scan can't see (R1-NEON-D1-018)", () => {
    expect(qualify(`SELECT * FROM flows_runs WHERE x = E'a\\'flows_runs\\'b'`, "s")).toBeUndefined()
    expect(qualify(`SELECT * FROM flows_runs WHERE x = e'plain'`, "s")).toBeUndefined()
    expect(qualify(`SELECT * FROM flows_runs WHERE x =E'plain'`, "s")).toBeUndefined()
    // An identifier ending in `e` before a literal is not an escape-string prefix.
    expect(qualify(`SELECT x FROM flows_runs WHERE note = 'same'`, "s"))
      .toBe(`SELECT x FROM "s".flows_runs WHERE note = 'same'`)
    expect(qualify(`SELECT x FROM flows_runs WHERE note LIKE'e'`, "s"))
      .toBe(`SELECT x FROM "s".flows_runs WHERE note LIKE'e'`)
  })

  it.each([
    ["a non-ASCII name that lowercases to an engine name", `SELECT id FROM flows_K`],
    ["a memory lookalike", `SELECT * FROM memory_notes_backup`],
    ["a quoted memory table", `SELECT * FROM "memory_notes"`],
    ["a qualified memory table", `SELECT * FROM public.memory_notes`],
    ["a quoted column on a memory table", `SELECT "id" FROM memory_notes`],
    ["a memory lock", `SELECT id FROM memory_notes FOR UPDATE`],
    ["a memory write", `DELETE FROM memory_notes WHERE id = $1`],
    ["a memory alias", `SELECT id AS memory_notes FROM memory_notes`],
    ["a mixed memory join", `SELECT * FROM memory_notes n JOIN sessions s ON true`],
    ["a memory comma join", `SELECT * FROM memory_notes, sessions`],
    ["a schema-dependent call", `SELECT resolve_id(id) FROM memory_notes`],
    ["a non-ASCII function", `SELECT résumé(id) FROM memory_notes`],
    ["a schema-dependent type", `SELECT id::note_id FROM memory_notes`],
    ["a memory table function", `SELECT * FROM memory_notes($1)`],
    ["a write", `INSERT INTO flows_runs (a) VALUES ($1)`],
    ["an update", `UPDATE flows_runs SET a = 1`],
    ["a CTE, which could write", `WITH x AS (DELETE FROM flows_runs RETURNING *) SELECT * FROM x`],
    ["a locking read", `SELECT 1 FROM flows_runs FOR UPDATE`],
    ["a shared locking read", `SELECT 1 FROM flows_runs FOR SHARE`],
    ["no engine table", `SELECT 1`],
    ["another schema's table", `SELECT * FROM sessions`],
    ["an engine table beside another", `SELECT * FROM flows_runs JOIN sessions ON true`],
    ["a comma join", `SELECT * FROM flows_runs, sessions`],
    ["an aliased comma join", `SELECT * FROM flows_runs r, sessions`],
    ["a set-returning function", `SELECT * FROM unnest($1::text[]) u JOIN flows_runs r ON true`],
    ["a quoted table", `SELECT * FROM "flows_migrations"`],
    ["an already qualified table", `SELECT * FROM public.flows_runs`],
    ["a name resolved at run time", `SELECT to_regclass('flows_runs'), x FROM flows_runs`],
    ["the current schema", `SELECT current_schema(), x FROM flows_runs`],
    ["a catalog function", `SELECT pg_advisory_xact_lock(1), x FROM flows_runs`],
    ["a second statement", `SELECT 1 FROM flows_runs; DROP TABLE flows_runs`],
    ["a line comment", `SELECT 1 FROM flows_runs -- flows_a`],
    ["a block comment", `SELECT 1 /* x */ FROM flows_runs`],
    ["a dollar quote", `SELECT $$flows_runs$$, x FROM flows_runs`],
    ["a tagged dollar quote", `SELECT $tag$ see flows_runs $tag$ AS note, x FROM flows_runs`],
    ["an engine-named alias", `SELECT count(*) AS flows_total FROM flows_runs`],
    ["an engine-named column", `SELECT x FROM flows_runs ORDER BY flows_rank`],
    ["an engine-named type", `SELECT x FROM flows_runs WHERE k = $1::flows_kind`],
    ["a comma join after ON", `SELECT a.x FROM flows_a a JOIN flows_b b ON a.id = b.id, sessions s`],
    ["a comma join after a subquery", `SELECT t.x FROM (SELECT x FROM flows_a) t, sessions`],
    ["a parenthesized join", `SELECT x FROM (sessions s JOIN flows_a a ON a.id = s.id)`],
    ["a TABLE query", `SELECT x FROM flows_a WHERE id IN (TABLE sessions)`],
    ["a dollar sign ending the text", `SELECT x FROM flows_runs WHERE y = $`],
    ["an unbalanced parenthesis", `SELECT x) FROM flows_runs, sessions`],
    ["a comma join inside a subquery", `SELECT n FROM (SELECT 1 AS n FROM flows_a JOIN flows_b ON true, s) t`],
    ["an unterminated literal", `SELECT 'x FROM flows_runs`]
  ])("keeps %s framed", (_, sql) => {
    expect(qualify(sql, "s")).toBeUndefined()
  })
})

const url = process.env.SMITHERS_TEST_PG_URL

describe.skipIf(!url)("a lone read over PostgreSQL", () => {
  const client = (schema: string) =>
    Effect.map(
      Layer.build(PostgresDatabase.layer({ url: url!, driver: Pg, schema })),
      (built) => Context.get(built, SqlClient)
    )

  it("isolates note reads across pooled clients and sees uncommitted notes only inside their transaction", async () => {
    const [a, b] = [TestSchemas.schemaName("notea"), TestSchemas.schemaName("noteb")]
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const first = yield* client(a)
      const second = yield* client(b)
      yield* Effect.addFinalizer(() =>
        Effect.all([TestDatabase.dropSchema(first, a), TestDatabase.dropSchema(second, b)]).pipe(Effect.orDie)
      )
      const read = `SELECT id FROM memory_notes ORDER BY id`
      yield* first.unsafe(`CREATE TABLE memory_notes (id TEXT)`)
      yield* first.unsafe(`INSERT INTO memory_notes VALUES ('first')`)
      expect((yield* Effect.result(second.unsafe(read)))._tag).toBe("Failure")
      yield* second.unsafe(`CREATE TABLE memory_notes (id TEXT)`)
      yield* second.unsafe(`INSERT INTO memory_notes VALUES ('second')`)
      expect(yield* second.unsafe(read)).toEqual([{ id: "second" }])
      yield* first.withTransaction(Effect.gen(function*() {
        yield* first.unsafe(`INSERT INTO memory_notes VALUES ('pending')`)
        expect(yield* first.unsafe(read)).toEqual([{ id: "first" }, { id: "pending" }])
        return yield* Effect.fail("rollback" as const)
      })).pipe(Effect.ignore)
      expect(yield* first.unsafe(read)).toEqual([{ id: "first" }])
    })))
  })

  it("reads its own schema's table, never another's or public's of the same name, and a missing one fails", async () => {
    const [a, b] = [TestSchemas.schemaName("quala"), TestSchemas.schemaName("qualb")]
    const table = `flows_q_${a.replace(/\W/g, "")}`
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const first = yield* client(a)
      const second = yield* client(b)
      yield* Effect.addFinalizer(() =>
        Effect.all([
          TestDatabase.dropSchema(first, a),
          TestDatabase.dropSchema(second, b),
          first.withTransaction(first.unsafe(`DROP TABLE IF EXISTS public.${table}`))
        ]).pipe(Effect.orDie)
      )
      yield* first.withTransaction(first.unsafe(`CREATE TABLE ${table} (who TEXT)`))
      yield* first.withTransaction(first.unsafe(`INSERT INTO ${table} VALUES ('first')`))
      yield* second.withTransaction(second.unsafe(`CREATE TABLE ${table} (who TEXT)`))
      yield* second.withTransaction(second.unsafe(`INSERT INTO ${table} VALUES ('second')`))
      yield* first.withTransaction(first.unsafe(`CREATE TABLE public.${table} (who TEXT)`))
      yield* first.withTransaction(first.unsafe(`INSERT INTO public.${table} VALUES ('public')`))
      expect(yield* first.unsafe(`SELECT who FROM ${table}`)).toEqual([{ who: "first" }])
      expect(yield* second.unsafe(`SELECT who FROM ${table}`)).toEqual([{ who: "second" }])
      // No schema of the name's own, public has none either: it fails rather than read elsewhere.
      const missing = yield* Effect.result(first.unsafe(`SELECT who FROM flows_q_never_created`))
      expect(missing._tag).toBe("Failure")
      // A read inside a transaction goes on seeing that transaction.
      yield* first.withTransaction(Effect.gen(function*() {
        yield* first.unsafe(`INSERT INTO ${table} VALUES ('uncommitted')`)
        expect(yield* first.unsafe(`SELECT who FROM ${table} ORDER BY who`)).toEqual([{ who: "first" }, {
          who: "uncommitted"
        }])
        return yield* Effect.fail("rollback" as const)
      })).pipe(Effect.ignore)
      expect(yield* first.unsafe(`SELECT who FROM ${table}`)).toEqual([{ who: "first" }])
    })))
  })
})
