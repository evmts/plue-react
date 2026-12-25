import * as RunStore from "@smthrs/run-store/RunStore"
import * as Effect from "effect/Effect"
import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import * as Corpus from "../bench/Corpus.ts"
import * as Store from "../bench/Store.ts"
import * as CauseIndex from "../src/CauseIndex.ts"
import * as IndexedSql from "../src/IndexedSql.ts"
import * as Oracle from "./Oracle.ts"
import { contents, everything, indexed, install, rebuilt, sql, store } from "./Stores.ts"

test("the index and the plain SQL both give the obvious answers", async () => {
  const filename = await store(3_000)
  const expected = Oracle.answers(filename)
  assert.ok(expected.causes.length > 30)
  assert.ok(expected.causes.some(({ failed, open }) => open > 0 && open < failed))
  assert.deepEqual(await indexed(filename), expected)
  const plain = await Store.run(filename, { install }, Effect.flatMap(IndexedSql.make(Store.facetPaths), everything))
  assert.deepEqual(plain, expected)
})

test("a planted cause is found, and a facet that does not matter is not blamed", async () => {
  const filename = await store(8_000)
  const { causes, explained } = Oracle.answers(filename)
  const cause = causes.find(({ text }) => text.includes("ECONNREFUSED"))!
  const found = (await indexed(filename)).explained[cause.id] as typeof explained[string]
  assert.deepEqual(found.differences.map(({ facet, share, value }) => [facet, value, share]), [["region", "eu-west", 1]])
  const others = causes.filter(({ id }) => id !== cause.id).flatMap(({ id }) => explained[id]!.differences)
  assert.ok(others.length <= 1, `${others.length} chance differences reported`)
})

test("the plain SQL's full reads never open a run's stored state", async () => {
  const filename = await store(400)
  const prepare = DatabaseSync.prototype.prepare
  const statements = new Set<string>()
  try {
    DatabaseSync.prototype.prepare = function(text) {
      statements.add(text)
      return prepare.call(this, text)
    }
    await Store.run(filename, { install }, Effect.flatMap(IndexedSql.make(Store.facetPaths), everything))
  } finally {
    DatabaseSync.prototype.prepare = prepare
  }
  // A run kept before failures were recorded has its raw cause read from its state.
  const reads = [...statements].filter((text) =>
    /INDEXED BY flows_runs_(problem|retry_of|settled_facets)_idx/.test(text) && !text.includes("$.result.exit.cause"))
  assert.equal(reads.length, 4)
  const db = new DatabaseSync(filename, { readOnly: true })
  const { rootpage } = db.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'flows_runs'").get()!
  for (const text of reads) {
    const program = db.prepare(`EXPLAIN ${text}`).all()
    const table = program.find((step) => step["opcode"] === "OpenRead" && step["p2"] === rootpage)
    const opened = program.filter((step) => step["opcode"] === "Column" && step["p1"] === table?.["p1"])
    assert.deepEqual(opened, [], text)
  }
  db.close()
})

const state = (more: object = {}) =>
  JSON.stringify({ version: 1, flowName: "shop/order", payload: { region: "eu-west" }, capabilityCeilings: [], onParentExit: "cancel", ...more })
const failure = (message: string, tag = "HttpError") => ({
  result: { _tag: "Complete", exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: tag, message } }] } },
  failure: { executionId: "x", tag, message, action: "shop/charge", nodeId: "root", attempts: 1, retryable: false }
})
const owner = { hostId: "test", pid: 1, nonce: "n" }

/** One run through the real run store, from created to `status`. */
const settle = (id: string, status: "completed" | "failed" | "cancelled", settledState: string, options?: RunStore.CreateOptions) =>
  Effect.gen(function*() {
    const runs = yield* RunStore.RunStore
    yield* runs.create(id, settledState, options)
    const row = yield* runs.get(id)
    const claimed = yield* runs.claimAndOwn(id, row, owner, Date.now())
    const moved = yield* runs.transitionOwned(id, owner, status, settledState)
    assert.deepEqual([claimed._tag, moved._tag], ["Activated", "Transitioned"])
  })

test("kept up change by change through the real run store, it equals an index built at once", async () => {
  const filename = await store()
  const random = Corpus.random(4418)
  const plain = await Store.run(filename, { install }, Effect.gen(function*() {
    const index = yield* Store.causeIndex(7)
    const plain = yield* IndexedSql.make(Store.facetPaths)
    const runs = yield* RunStore.RunStore
    const failed: Array<string> = []
    for (let step = 0; step < 400; step++) {
      const id = `step-${step}`
      const kind = random.int(10)
      if (kind < 4) {
        yield* settle(id, "failed", state(failure(`status code ${random.pick([500, 503])}`)))
        failed.push(id)
      } else if (kind < 6) yield* settle(id, "completed", state())
      else if (kind < 8 && failed.length > 0) {
        const source = random.pick(failed)
        yield* settle(id, random.pick(["completed", "failed"]), state({ ...failure("again"), retryFrom: { source, step: "Charge", boundaries: [] } }))
      } else if (kind === 8 && failed.length > 0) {
        yield* Effect.sync(() => sql(filename, `DELETE FROM flows_runs WHERE run_id = '${failed.splice(random.int(failed.length), 1)[0]}'`))
      } else {
        yield* runs.create(id, state())
        const row = yield* runs.get(id)
        yield* runs.claimAndOwn(id, row, owner, Date.now())
        yield* runs.heartbeat(id, owner, Date.now())
      }
      if (random.int(3) === 0) yield* index.catchUp
      if (random.int(5) === 0) yield* plain.causes()
    }
    return yield* everything(plain)
  }))
  await indexed(filename)
  const kept = contents(filename)
  assert.deepEqual(kept, await rebuilt(filename))
  const expected = Oracle.answers(filename)
  assert.deepEqual(await indexed(filename), expected)
  assert.deepEqual(plain, expected)
})

test("a retry closes the run it retries, and deleting the retry opens it again", async () => {
  const filename = await store()
  const open = () => indexed(filename).then(({ causes }) => causes.map((cause) => [cause.failed, cause.open]))
  await Store.run(filename, { install }, settle("a", "failed", state(failure("status code 503"))))
  assert.deepEqual(await open(), [[1, 1]])
  await Store.run(filename, { install }, Effect.flatMap(RunStore.RunStore, (runs) =>
    runs.create("a~retry", state({ retryFrom: { source: "a", step: "Charge", boundaries: [] } }))))
  assert.deepEqual(await open(), [[1, 0]], "a retry that is only admitted already counts")
  sql(filename, "DELETE FROM flows_runs WHERE run_id = 'a~retry'")
  assert.deepEqual(await open(), [[1, 1]])
})

test("a cause that has since been joined with others is refused by its old id, not answered with less", async () => {
  const filename = await store()
  const seat = (name: string) => settle(name, "failed", state(failure(`No seat for ${name}`)))
  await Store.run(filename, { install }, Effect.gen(function*() {
    const index = yield* Store.causeIndex()
    for (const name of ["maria", "aiko", "noor", "pavel"]) yield* seat(name)
    const { causes } = yield* index.causes()
    assert.equal(causes.length, 4)
    yield* seat("hana")
    const joined = yield* index.causes()
    assert.deepEqual(joined.causes.map(({ open, text }) => [open, text]), [[5, "No seat for <*>"]])
    const refused = yield* Effect.flip(index.openRuns(causes[0]!.id))
    assert.equal(refused.code, "unknown_cause")
  }))
})

test("runs other runs started do not count, and a later round counts once as its first round does", async () => {
  const filename = await store()
  await Store.run(filename, { install }, Effect.gen(function*() {
    yield* settle("root", "completed", state({ result: { _tag: "Handoff" } }))
    yield* settle("root~1", "failed", state(failure("status code 503")), { parentRunId: "root", lineageId: "root", roundOrdinal: 1 })
    yield* settle("child", "failed", state(failure("status code 503")), { parentRunId: "root" })
  }))
  const found = await indexed(filename)
  assert.deepEqual(found, Oracle.answers(filename))
  assert.deepEqual(Object.values(found.open).flat().map((run: any) => run.runId), ["root~1"])
})

test("a run kept before failures were recorded shows a closed code and none of its text", async () => {
  const filename = await store()
  const secret = "hunter2 at /home/someone"
  const { failure: _, ...old } = failure(secret)
  await Store.run(filename, { install }, settle("old", "failed", state(old)))
  const { causes } = await indexed(filename)
  assert.equal(causes.length, 1)
  assert.equal(causes[0]!.text, "")
  assert.ok(!JSON.stringify(contents(filename)).includes("hunter2"))
  assert.deepEqual(await indexed(filename), Oracle.answers(filename))
})

test("a restored store or a new meaning of the facets rebuilds the index", async () => {
  const filename = await store(400)
  const first = await indexed(filename)
  const restored = "5".repeat(32)
  sql(filename, `UPDATE flows_run_source SET source = '${restored}'`)
  assert.deepEqual(await indexed(filename), first)
  const position = await Store.run(filename, { install }, Effect.flatMap(Store.causeIndex(), (index) => index.causes()))
  assert.equal(position.source, restored)
  const renamed = { version: "2", of: () => ({ always: "same" }) }
  await Store.run(filename, { install }, Effect.flatMap(CauseIndex.make({ facets: renamed }), (index) => index.causes()))
  const db = new DatabaseSync(filename, { readOnly: true })
  const facets = db.prepare("SELECT DISTINCT facet FROM flows_cause_cells ORDER BY facet").all().map((row: any) => row.facet)
  db.close()
  assert.deepEqual(facets, ["", "actor", "always", "door"])
})

test("a bounded catch-up says how far behind it is", async () => {
  const filename = await store(1_000)
  const [one, rest] = await Store.run(filename, { install }, Effect.gen(function*() {
    const index = yield* Store.causeIndex(100)
    return [yield* index.causes({ pages: 1 }), yield* index.causes()] as const
  }))
  assert.ok(one.behind > 0)
  assert.equal(rest.behind, 0)
  assert.equal(one.revision + one.behind, rest.revision)
})
