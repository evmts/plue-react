import assert from "node:assert/strict"
import * as Effect from "effect/Effect"
import { randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { Comment, Item } from "../bench/corpus.ts"
import { commit, COMMENTS, comments, inserts, items, ITEMS, READABLE, SOURCES, sync } from "../bench/device.ts"
import { type NodeDatabase, program } from "../bench/node.ts"
import * as Recall from "../src/Recall.ts"

const file = () => join(tmpdir(), `recall-${randomUUID()}.sqlite`)
const item = (number: number, title: string, body: string, more: Partial<Item> = {}): Item => ({
  id: `i${number}`, number, kind: "issue", title, body, state: "open", createdAt: "2026-01-01", updatedAt: "2026-01-01", deletedAt: null, ...more
})
const comment = (id: string, itemId: string, body: string, more: Partial<Comment> = {}): Comment => ({
  id, itemId, authorLogin: "a", body, createdAt: "2026-01-01", deletedAt: null, ...more
})
const corpus = {
  items: [
    item(1, "Tabs lose sync", "The SharedSqliteWorker stops after a peer commits: abcd bcde."),
    item(2, "Slow first paint", "Fonts block rendering.\n\nSee the waterfall."),
    item(3, "Ünïcode Straße bug", "Не удаётся открыть файл 日本語のテキスト 🚀🚀🚀")
  ],
  comments: [
    comment("c1", "i2", "Bisected to the hydration-cycle change, not fonts."),
    comment("c2", "i1", "Same waterfall here.")
  ]
}
const numbers = (answer: Recall.Answer) => answer.hits.map((hit) => hit.row.number).sort()

/** A program with the corpus synced and searchable. */
const ready = (database: NodeDatabase) =>
  Effect.gen(function*() {
    const device = yield* sync(corpus)
    const recall = yield* Recall.make(database, SOURCES)
    assert.deepEqual(yield* recall.prepare(), [])
    const ask = (text: string, readable: ReadonlyArray<string> = READABLE) => recall.search(text, { readable })
    return { ...device, recall, ask }
  })
const indexed = async (database: NodeDatabase) => {
  const [docs] = await database.execute<{ n: number }>("SELECT count(*) AS n FROM recall_doc")
  const [texts] = await database.execute<{ n: number }>("SELECT count(*) AS n FROM recall_text")
  return [docs!.n, texts!.n]
}

test("finds bodies, comments, fragments and numbers, and opens the comment's issue", () =>
  program(file(), (database) =>
    Effect.gen(function*() {
      const { ask } = yield* ready(database)
      assert.deepEqual(numbers(yield* ask("sqlitework")), [1])
      assert.deepEqual(numbers(yield* ask("WATERFALL")), [1, 2])
      assert.deepEqual(numbers(yield* ask("tabs lose")), [1])
      assert.deepEqual(numbers(yield* ask("#2")), [])
      const { complete, hits: [hit] } = yield* ask("hydration cycle")
      assert.equal(complete, true)
      assert.equal(hit!.row.number, 2)
      assert.equal(hit!.within!.id, "c1")
      assert.match(hit!.snippet, /hydration-cycle/)
    })))

test("matches text in any script, in either case", () =>
  program(file(), (database) =>
    Effect.gen(function*() {
      const { ask } = yield* ready(database)
      for (const text of ["ÜNÏCODE", "straße", "НЕ УДАЁТСЯ", "日本語", "🚀🚀🚀"]) {
        assert.deepEqual(numbers(yield* ask(text)), [3], text)
      }
    })))

test("finds nothing that isn't there, and takes SQL and FTS syntax as text", () =>
  program(file(), (database) =>
    Effect.gen(function*() {
      const { ask } = yield* ready(database)
      // Every three-letter sequence of `abcde` is in the first issue, and the word is not.
      for (
        const text of ["zebra", "abcde", "fonts sqliteworker", "\"", "\"\"\" OR title:*", "NEAR(tabs sync)", "'; DROP TABLE x;--", "tabs*", "^tabs", "a".repeat(5000)]
      ) assert.deepEqual((yield* ask(text)).hits, [], text)
      assert.deepEqual(numbers(yield* ask("sync")), [1])
    })))

test("an index entry that no longer matches its row is never shown", () =>
  program(file(), (database) =>
    Effect.gen(function*() {
      const { ask } = yield* ready(database)
      yield* Effect.promise(async () => {
        // Damage the index only: it now claims every row says `zebra`.
        await database.execute("DELETE FROM recall_text")
        await database.execute("INSERT INTO recall_text (rowid, title, body) SELECT id, 'zebra', 'zebra' FROM recall_doc")
      })
      assert.deepEqual((yield* ask("zebra")).hits, [])
    })))

test("follows edits, deletions, tombstones and evictions in the transaction that makes them", () =>
  program(file(), (database) =>
    Effect.gen(function*() {
      const { ask, comments, items } = yield* ready(database)
      const i = yield* Effect.promise(() => items.controls)
      const c = yield* Effect.promise(() => comments.controls)
      const write = (type: "insert" | "update" | "delete", value: Item) => Effect.promise(() => commit(i, [{ type, value }]))
      yield* write("update", { ...corpus.items[0]!, body: "Now about giraffes." })
      assert.deepEqual(numbers(yield* ask("giraffe")), [1])
      assert.deepEqual((yield* ask("sqlitework")).hits, [])
      yield* write("update", { ...corpus.items[1]!, deletedAt: "2026-02-02" })
      assert.deepEqual(numbers(yield* ask("waterfall")), [1])
      assert.deepEqual((yield* ask("bisected")).hits, [], "a comment of a deleted issue")
      yield* write("delete", corpus.items[2]!)
      assert.deepEqual((yield* ask("straße")).hits, [])
      yield* write("insert", item(9, "New", "Fresh ostrich"))
      assert.deepEqual(numbers(yield* ask("ostrich")), [9])
      // What `ElectricCollection.evict` does when a reader loses the repository.
      yield* Effect.promise(async () => {
        for (const controls of [i, c]) {
          controls.begin()
          controls.truncate()
          await controls.commit()
        }
      })
      assert.deepEqual((yield* ask("ostrich")).hits, [])
      assert.deepEqual(yield* Effect.promise(() => indexed(database)), [0, 0])
    })))

test("searches only what is readable now, and never a comment without its issue", () =>
  program(file(), (database) =>
    Effect.gen(function*() {
      const { ask } = yield* ready(database)
      for (const readable of [[], [COMMENTS], ["issue-items:github/other/repo"]]) {
        assert.deepEqual(yield* ask("waterfall", readable), { hits: [], complete: false })
      }
      assert.deepEqual(numbers(yield* ask("waterfall", [ITEMS])), [2])
    })))

test("a commit that fails leaves the index as it was", () =>
  program(file(), (database) =>
    Effect.gen(function*() {
      const { ask } = yield* ready(database)
      const [{ name: table }] = (yield* Effect.promise(() =>
        database.execute<{ name: string }>("SELECT table_name AS name FROM collection_registry WHERE collection_id = ?", [ITEMS])
      )) as [{ name: string }]
      yield* Effect.promise(async () => {
        await database.execute("BEGIN")
        await database.execute(`UPDATE "${table}" SET value = json_set(value, '$.body', 'phantom text')`)
        assert.deepEqual(numbers(await Effect.runPromise(ask("phantom"))), [1, 2, 3])
        await database.execute("ROLLBACK")
      })
      assert.deepEqual((yield* ask("phantom")).hits, [])
      assert.deepEqual(numbers(yield* ask("sqlitework")), [1])
    })))

test("an interrupted build resumes, says it is incomplete until then, and misses no row written meanwhile", async () => {
  const path = file()
  const many = Array.from({ length: 50 }, (_, n) => item(n + 1, `Row ${n + 1}`, `common word${n + 1}end`))
  await program(path, (database) =>
    Effect.gen(function*() {
      yield* sync({ items: many, comments: [] })
      const recall = yield* Recall.make(database, SOURCES)
      let batches = 0
      database.failWhen((sql) => sql.startsWith("UPDATE recall_progress_") && ++batches > 2)
      yield* Effect.flip(recall.prepare({ batch: 10 }))
      database.failWhen(undefined)
      const partial = yield* recall.search("common", { readable: READABLE, limit: 50 })
      assert.equal(partial.hits.length, 20)
      assert.equal(partial.complete, false)
    }))
  await program(path, (database) =>
    Effect.gen(function*() {
      const opened = yield* items
      yield* (yield* comments).collection.restored
      yield* Effect.forkScoped(Effect.ignore(opened.collection.preload))
      const controls = yield* Effect.promise(() => opened.controls)
      yield* Effect.promise(() => commit(controls, inserts([item(99, "Ahead", "common late")])))
      const recall = yield* Recall.make(database, SOURCES)
      yield* recall.prepare({ batch: 10 })
      const whole = yield* recall.search("common", { readable: READABLE, limit: 60 })
      assert.equal(whole.hits.length, 51)
      assert.equal(whole.complete, true)
      assert.deepEqual(yield* Effect.promise(() => indexed(database)), [51, 51])
    }))
})

test("a table dropped and made again is indexed again, with nothing left of the old one", () =>
  program(file(), (database) =>
    Effect.gen(function*() {
      const { ask, recall } = yield* ready(database)
      const [row] = yield* Effect.promise(() =>
        database.execute<{ name: string; sql: string }>(
          `SELECT m.name, m.sql FROM sqlite_schema m JOIN collection_registry r ON m.name = r.table_name WHERE r.collection_id = ? AND m.type = 'table'`,
          [ITEMS]
        )
      )
      yield* Effect.promise(async () => {
        await database.execute(`DROP TABLE "${row!.name}"`)
        assert.deepEqual((await Effect.runPromise(ask("sqlitework"))).hits, [])
        assert.deepEqual(await Effect.runPromise(recall.prepare()), [ITEMS])
        await database.execute(row!.sql)
        await database.execute(`INSERT INTO "${row!.name}" (key, value, row_version) VALUES ('s:i7', ?, 1)`, [
          JSON.stringify(item(7, "Again", "walrus"))
        ])
      })
      assert.deepEqual(yield* recall.prepare(), [])
      assert.deepEqual(numbers(yield* ask("walrus")), [7])
      assert.deepEqual((yield* ask("sqlitework")).hits, [])
    })))

test("says so when a question matches more than it returns, or is too short to look up", () =>
  program(file(), (database) =>
    Effect.gen(function*() {
      const { recall } = yield* ready(database)
      const one = yield* recall.search("waterfall", { readable: READABLE, limit: 1 })
      assert.deepEqual([one.hits.length, one.complete], [1, false])
      assert.deepEqual(yield* recall.search("ab", { readable: READABLE }), { hits: [], complete: false })
    })))

test("a broken index fails the commits it rides in, and is rebuilt or removed by the next program", async () => {
  const path = file()
  /** Writes one new issue through the synced collection; whether the device stored it. */
  const write = (database: NodeDatabase, device: Effect.Success<typeof items>, n: number) =>
    Effect.promise(async () => {
      const controls = await device.controls
      await commit(controls, inserts([item(n, "Later", `later text${n}`)])).catch(() => undefined)
      const [{ name: table }] = await database.execute<{ name: string }>(
        "SELECT table_name AS name FROM collection_registry WHERE collection_id = ?",
        [ITEMS]
      ) as [{ name: string }]
      return (await database.execute(`SELECT 1 FROM "${table}" WHERE key = ?`, [`s:i${n}`])).length === 1
    })
  const reopened = Effect.gen(function*() {
    const device = yield* items
    yield* (yield* comments).collection.restored
    yield* device.collection.restored
    yield* Effect.forkScoped(Effect.ignore(device.collection.preload))
    return device
  })
  await program(path, (database) =>
    Effect.gen(function*() {
      const { items } = yield* ready(database)
      yield* Effect.promise(() => database.execute("DROP TABLE recall_text"))
      assert.equal(yield* write(database, items, 20), false)
    }))
  await program(path, (database) =>
    Effect.gen(function*() {
      const device = yield* reopened
      const recall = yield* Recall.make(database, SOURCES)
      yield* recall.prepare()
      assert.equal(yield* write(database, device, 21), true)
      for (const text of ["text21", "sqlitework"]) {
        assert.equal((yield* recall.search(text, { readable: READABLE })).hits.length, 1, text)
      }
      yield* recall.remove
      assert.equal(yield* write(database, device, 22), true)
      assert.deepEqual(yield* Effect.promise(() => database.execute("SELECT name FROM sqlite_schema WHERE name GLOB 'recall_*'")), [])
    }))
})
