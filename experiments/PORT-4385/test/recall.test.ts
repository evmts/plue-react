import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import type { Files } from "../src/evidence.ts"
import { checkout } from "../src/files.ts"
import * as Grounded from "../src/grounded.ts"
import { original, storeLayer } from "../src/original.ts"
import { repository } from "./support.ts"

const { effect, Flows, MemoryStore, Recall, RecallKeyword, WithMemory } = await original.load()
const { Effect } = effect

/** Runs `body` against a fresh file-backed store of the original package. */
const withStore = async (body: () => Generator<any, any, any>) => {
  const layer = await storeLayer(join(mkdtempSync(join(tmpdir(), "grounded-store-")), "memory.db"))
  return Effect.runPromise(
    Effect.gen(function*() {
      const store: any = yield* MemoryStore.MemoryStore
      yield* store.enableFts("flow")
      return yield* Effect.gen(body)
    }).pipe(Effect.provide(layer))
  )
}
const bank = "flow-shop"
const namespace = { kind: "flow", id: "shop" } as const
const none: Files = { read: () => undefined, successors: () => [] }
const keys = (rows: ReadonlyArray<{ key: string }>) => rows.map((row) => row.key).sort()

describe("rows without evidence answer as the original does", () => {
  it("returns the same rows as keyword recall for whole words, through every filter", () =>
    withStore(function*() {
      const store: any = yield* MemoryStore.MemoryStore
      const say = (key: string, text: string, tags: Array<string> = []) =>
        Flows.runRemember({ bank, key, text, tags })
      yield* say("build", "Compile the checkout package with the bundler", ["scope:web"])
      yield* say("deploy", "Release the checkout service on Tuesday")
      yield* say("unrelated", "Lunch is at noon")
      yield* Flows.runRemember({ bank, key: "expired", text: "The checkout freeze is on", ttlMs: 0 })
      yield* Flows.runRemember({ bank: "flow-other", key: "foreign", text: "Another checkout entirely" })
      const note = (id: string, text: string, more = {}) =>
        store.putNote({ namespace, id, text, tags: [], provenance: {}, ...more })
      yield* note("old", "The checkout owner is team blue")
      yield* note("new", "The checkout owner is team green", { supersedes: ["old"] })
      yield* note("pending", "The checkout may move", { status: "pending" })
      yield* Effect.sleep("5 millis")
      for (
        const input of [
          { banks: [bank], query: "checkout" },
          { banks: [bank], query: "checkout owner" },
          { banks: [bank, "shop"], query: "checkout" },
          { banks: [bank, "flow-other"], query: "checkout" },
          { banks: [bank], query: "checkout", tagGroups: [{ tags: ["scope:web"], match: "any" }] },
          { banks: [bank], query: "absent" },
          { banks: [bank], query: "" },
          { banks: [], query: "checkout" }
        ]
      ) {
        const theirs = yield* RecallKeyword.recall(input)
        const ours = yield* Grounded.recallRows(none)(input)
        assert.deepEqual(keys(ours), keys(theirs), JSON.stringify(input))
        assert.ok(ours.every((row: any) => row.evidence === "unbound"))
        const texts = (rows: Array<any>) => new Map(rows.map((row) => [row.key, row.text]))
        assert.deepEqual(texts(ours), texts(theirs))
      }
      const rows = yield* Grounded.recallRows(none)({ banks: [bank], query: "checkout" })
      assert.deepEqual(keys(rows), ["build", "deploy", "new"])
    }))

  it("cuts a row that overflows the budget exactly as the original does", () =>
    withStore(function*() {
      yield* Flows.runRemember({ bank, key: "long", text: `checkout ${"é".repeat(3_000)}` })
      for (const maxTokens of [50, 120, 500, 2048]) {
        const input = { banks: [bank], query: "checkout", maxTokens }
        const cut = (rows: Array<any>) => rows.map((row) => row.text)
        const [ours, theirs] = [yield* Grounded.recallRows(none)(input), yield* RecallKeyword.recall(input)]
        assert.ok(cut(ours).every((text, at) => Math.abs(text.length - cut(theirs)[at]!.length) < 24))
        assert.equal(ours.length, theirs.length)
      }
    }))

  it("query text is never an FTS operator", () =>
    withStore(function*() {
      yield* Flows.runRemember({ bank, key: "a", text: "alpha beta" })
      for (const query of [`"alpha`, "alpha NOT beta", "text: alpha", "alpha*", "(alpha", "NEAR(alpha beta)"]) {
        assert.deepEqual(keys(yield* Grounded.recallRows(none)({ banks: [bank], query })), ["a"], query)
      }
    }))
})

describe("grounded rows", () => {
  const start = {
    "limits.ts": "export const busyTimeoutMs = 10_000\nexport const maxRetries = 3\n",
    "package.json": `{\n  "name": "shop",\n  "scripts": {\n    "test": "jest"\n  }\n}\n`
  }
  const facts = [
    {
      bank,
      key: "busy",
      text: "busyTimeoutMs is 10000.",
      evidence: [{ path: "limits.ts", quote: "export const busyTimeoutMs = 10_000" }]
    },
    {
      bank,
      key: "retries",
      text: "maxRetries is 3.",
      evidence: [{ path: "limits.ts", quote: "export const maxRetries = 3" }]
    },
    {
      bank,
      key: "test",
      text: "The test script runs `jest`.",
      evidence: [{ path: "package.json", quote: `"test": "jest"` }]
    }
  ]
  const query = { banks: [bank], query: "busyTimeoutMs maxRetries test" }

  it("follows the files between two recalls, while the original repeats itself", () =>
    withStore(function*() {
      const { root, write } = repository(start)
      const files = checkout(root)
      for (const fact of facts) yield* Grounded.remember(files)(fact)
      const answers = function*() {
        const rows: Array<any> = yield* Grounded.recallRows(files)(query)
        return Object.fromEntries(rows.map((row) => [row.key, `${row.evidence}: ${row.text}`]))
      }
      assert.deepEqual(yield* answers(), {
        busy: "current: busyTimeoutMs is 10000.",
        retries: "current: maxRetries is 3.",
        test: "current: The test script runs `jest`."
      })
      write("limits.ts", "// Tuned.\nexport const busyTimeoutMs = 30_000\n")
      write("package.json", start["package.json"].replace("jest", "vitest run"))
      assert.deepEqual(yield* answers(), {
        busy: "changed: busyTimeoutMs is 30000.",
        test: "changed: The test script runs `vitest run`."
      })
      const theirs: Array<any> = yield* RecallKeyword.recall(query)
      assert.deepEqual(theirs.map((row) => row.text).sort(), facts.map((fact) => fact.text).sort())
    }))

  it("negative control: with the old files it answers exactly as wrongly as the original", () =>
    withStore(function*() {
      const { root, write } = repository(start)
      const files = checkout(root)
      const old = new Map(Object.entries(start))
      for (const fact of facts) yield* Grounded.remember(files)(fact)
      write("limits.ts", "export const busyTimeoutMs = 30_000\n")
      const blind: Files = { read: (path) => old.get(path), successors: () => [] }
      const rows: Array<any> = yield* Grounded.recallRows(blind)(query)
      assert.deepEqual(rows.map((row) => row.text).sort(), facts.map((fact) => fact.text).sort())
    }))

  it("a live fact is still found under two hundred dead ones, and said once", () =>
    withStore(function*() {
      const lines = Array.from({ length: 200 }, (_, at) => `export const shardLimit${at} = ${at}`)
      const { root, write } = repository({ "limits.ts": lines.join("\n") })
      const files = checkout(root)
      for (const [at, quote] of lines.entries()) {
        const text = `shardLimit${at} is ${at}. The shard limit of worker ${at}.`
        yield* Grounded.remember(files)({ bank, key: `limit-${at}`, text, evidence: [{ path: "limits.ts", quote }] })
      }
      const quote = lines[7]!
      const text = `A shard has a limit on every worker in the whole pool, however many there are: shardLimit7 is 7.`
      yield* Grounded.remember(files)({ bank, key: "live", text, evidence: [{ path: "limits.ts", quote }] })
      yield* Grounded.remember(files)({ bank, key: "live-again", text, evidence: [{ path: "limits.ts", quote }] })
      write("limits.ts", `${quote}\n`)
      const rows: Array<any> = yield* Grounded.recallRows(files)({ banks: [bank], query: "shard limit worker" })
      assert.deepEqual(rows.map((row) => row.key).sort(), ["limit-7", "live"])
    }))

  it("looks at a bounded number of dead facts, and at the same dead lines once", () =>
    withStore(function*() {
      const lines = Array.from({ length: 600 }, (_, at) => `export const shardLimit${at} = ${at}`)
      const { root, write } = repository({ "limits.ts": lines.join("\n") })
      const files = checkout(root)
      const learn = (key: string, at: number) => {
        const text = `Note ${key}: shardLimit${at} is ${at}.`
        const evidence = [{ path: "limits.ts", quote: lines[at]! }]
        return Grounded.remember(files)({ bank, key, text, evidence })
      }
      const lookups = function*() {
        let looked = 0
        const counting: Files = { read: files.read, successors: (path) => (looked++, files.successors(path)) }
        const rows: Array<any> = yield* Grounded.recallRows(counting)({ banks: [bank], query: "note" })
        return [looked, rows.length]
      }
      for (let at = 0; at < 400; at++) yield* learn(`same-${at}`, 1)
      write("limits.ts", "export {}\n")
      assert.deepEqual(yield* lookups(), [1, 0])
      write("limits.ts", lines.join("\n"))
      for (let at = 0; at < 600; at++) yield* learn(`own-${at}`, at)
      write("limits.ts", "export {}\n")
      assert.deepEqual(yield* lookups(), [256, 0])
    }))

  it("keeps nothing when the quote is not in the file", () =>
    withStore(function*() {
      const store: any = yield* MemoryStore.MemoryStore
      const files = checkout(repository(start).root)
      const invented = { ...facts[0]!, evidence: [{ path: "limits.ts", quote: "export const busyTimeoutMs = 5" }] }
      const outcome = yield* Effect.result(Grounded.remember(files)(invented))
      assert.equal(outcome.failure?.code, "evidence_not_found")
      assert.equal(yield* store.getFact({ namespace, key: "busy" }), undefined)
    }))

  it("is a drop-in service: the recall flow, its policy boundary and its byte budget hold", () =>
    withStore(function*() {
      const { root } = repository(start)
      const files = checkout(root)
      for (const fact of facts) yield* Grounded.remember(files)(fact)
      yield* Flows.runRemember({ bank: "flow-secret", key: "s", text: "busyTimeoutMs elsewhere" })
      const recall = (input: any) => Flows.runRecall(input).pipe(Effect.provide(Grounded.layer(files)))
      const encoded = yield* effect.Schema.encodeUnknownEffect(Recall.Output)(yield* recall(query))
      assert.deepEqual(keys(encoded), ["busy", "retries", "test"])
      const policy = { banks: [bank], maxTokens: 2048 }
      const scoped = Flows.handlersFor(WithMemory.withMemory(Flows.recall, policy)).recall
      const under = (banks: Array<string>) =>
        Effect.result(scoped({ ...query, banks }).pipe(Effect.provide(Grounded.layer(files))))
      assert.deepEqual(keys((yield* under([])).success), ["busy", "retries", "test"])
      assert.equal((yield* under([bank, "flow-secret"])).failure?.code, "invalid_namespace")
      for (const maxTokens of [0, 2, 90, 120, 250, 2048]) {
        const rows: Array<any> = yield* recall({ ...query, maxTokens })
        assert.ok(rows.length === 0 || Buffer.byteLength(JSON.stringify(rows)) <= maxTokens, `${maxTokens}`)
        // A statement cut in half could be a false one, so a row is whole or absent.
        assert.ok(rows.every((row) => facts.some((fact) => fact.text === row.text)))
      }
    }))
})
