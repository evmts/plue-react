import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import type { Json } from "@smthrs/canonical/BoundedJson"
import { deriveKey, StoredKey } from "@smthrs/keys"
import * as CacheStore from "@smthrs/step-cache/CacheStore"
import type * as EffectDigest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import { layerStore } from "../bench/Workload.ts"
import { changedSince, find, maximumLeaves, maximumShapes, record } from "../src/ObservedCache.ts"
import { familyKey, inputOf, type InputOptions, resultKey, slotKey } from "../src/ObservedKey.ts"
import { observe } from "../src/Observer.ts"
import * as Programs from "./programs.ts"

/** Runs over the production SQLite store in a database that is never written to disk. */
const stored = <A, E>(program: Effect.Effect<A, E, CacheStore.CacheStore | EffectDigest.Digest>): Promise<A> =>
  Effect.runPromise(
    program.pipe(
      Effect.provide(layerStore(":memory:")),
      Effect.provide(NodeCrypto.layer),
      Effect.scoped
    ) as Effect.Effect<A, E>
  )

const family = familyKey({ action: "test/Step", implementationVersion: "v1" })

/** One step: answer from the cache, or run `body` and record it. */
const step = Effect.fnUntraced(function*(
  payload: Json,
  body: (view: any) => Json,
  options: InputOptions & { readonly runId?: string } = {}
) {
  const input = inputOf(payload, options)!
  const name = yield* family
  const found = yield* find(name, input)
  if (Option.isSome(found.hit)) return { ran: false, ...found.hit.value }
  const observation = observe(input.document)
  const result = JSON.parse(JSON.stringify(body(observation.view))) as Json
  const key = yield* record({
    family: name,
    input,
    shape: observation.finish(),
    known: found.shapes,
    result,
    runId: options.runId ?? "run-1"
  })
  return { ran: true, result, key: Option.getOrUndefined(key) }
})

describe("reuse", () => {
  it("answers when nothing the body read changed, and runs when something did", () =>
    stored(Effect.gen(function*() {
      const body = (view: any) => `${view.issue.title}!`
      expect(yield* step({ issue: { title: "a", labels: [] } }, body)).toMatchObject({ ran: true, result: "a!" })
      expect(yield* step({ issue: { title: "a", labels: ["x"] } }, body)).toMatchObject({ ran: false, result: "a!" })
      expect(yield* step({ issue: { title: "b", labels: ["x"] } }, body)).toMatchObject({ ran: true, result: "b!" })
    })))

  it("follows a body whose reads depend on what it read", () =>
    stored(Effect.gen(function*() {
      const body = (view: any) => view.pick.by === "a" ? view.from.a : view.from.b
      const at = (by: string, a: number, b: number) => ({ pick: { by }, from: { a, b } })
      expect(yield* step(at("a", 1, 2), body)).toMatchObject({ ran: true, result: 1 })
      expect(yield* step(at("a", 1, 3), body)).toMatchObject({ ran: false, result: 1 })
      expect(yield* step(at("b", 1, 3), body)).toMatchObject({ ran: true, result: 3 })
      expect(yield* step(at("b", 9, 3), body)).toMatchObject({ ran: false, result: 3 })
      expect(yield* step(at("a", 9, 3), body)).toMatchObject({ ran: true, result: 9 })
    })))

  it("counts a part of the payload the body returns as read", () =>
    stored(Effect.gen(function*() {
      const body = (view: any) => view.part
      expect(yield* step({ part: { x: [1] }, rest: {} }, body)).toMatchObject({ ran: true, result: { x: [1] } })
      expect(yield* step({ part: { x: [2] }, rest: {} }, body)).toMatchObject({ ran: true, result: { x: [2] } })
    })))

  it("runs again for a top-level scalar nobody reads, unless it is named as traced", () =>
    stored(Effect.gen(function*() {
      const body = (view: any) => view.of.n
      expect((yield* step({ of: { n: 1 }, attempt: 1 }, body)).ran).toBe(true)
      expect((yield* step({ of: { n: 1 }, attempt: 2 }, body)).ran).toBe(true)
      expect((yield* step({ of: { n: 1 } }, body)).ran).toBe(true)
      const traced = { traced: ["attempt"] }
      expect((yield* step({ of: { n: 5 }, attempt: 1 }, body, traced)).ran).toBe(true)
      expect((yield* step({ of: { n: 5 }, attempt: 2 }, body, traced)).ran).toBe(false)
    })))
})

describe("random bodies over random edit histories", () => {
  it("never answers wrongly through the real store, and reuses what an exact key cannot", () =>
    stored(Effect.gen(function*() {
      const counts = { steps: 0, exact: 0, observed: 0, possible: 0, wrong: 0 }
      const histories = yield* Effect.promise(() =>
        fc.sample(
          fc.tuple(
            Programs.document,
            Programs.program,
            fc.array(
              fc.tuple(fc.array(fc.nat(20), { minLength: 1, maxLength: 4 }), Programs.document, fc.boolean()),
              { minLength: 8, maxLength: 8 }
            )
          ),
          { numRuns: 200, seed: 4408 }
        )
      )
      for (const [index, [first, program, edits]] of histories.entries()) {
        const name = yield* familyKey({ history: index })
        const documents = edits.reduce<ReadonlyArray<Json>>(
          (all, [path, replacement, remove]) => [...all, Programs.edited(all.at(-1)!, path, replacement, remove)],
          [first]
        )
        const exact = new Set<string>()
        const answers = new Set<string>()
        for (const [at, document] of documents.entries()) {
          const input = inputOf(document)!
          const fresh = Programs.run(program, document)
          counts.steps++
          if (exact.has(JSON.stringify(document))) counts.exact++
          if (answers.has(fresh)) counts.possible++
          exact.add(JSON.stringify(document))
          answers.add(fresh)
          const found = yield* find(name, input)
          if (Option.isSome(found.hit)) {
            counts.observed++
            if (found.hit.value.result !== fresh) counts.wrong++
            continue
          }
          const observation = observe(input.document)
          const result = Programs.run(program, observation.view)
          yield* record({
            family: name,
            input,
            shape: observation.finish(),
            known: found.shapes,
            result,
            runId: `${at}`
          })
        }
      }
      console.log("histories", counts)
      expect(counts.wrong).toBe(0)
      expect(counts.observed).toBeGreaterThan(counts.exact)
    })))
})

describe("a declared key that says more than the payload", () => {
  const body = (view: any) => view.a.n
  const at = (x: number) => ({ a: { n: 1 }, b: { x } })
  it.each<readonly [string, (payload: Json, version: string) => unknown]>([
    ["as JSON text", (payload, version) => JSON.stringify({ ...payload as object, prompt: version })],
    ["as an object", (payload, version) => ({ payload, prompt: version })],
    ["as other text", (_, version) => `summarize/${version}`]
  ])("runs again when what it adds changes, %s", (form, keyed) =>
    stored(Effect.gen(function*() {
      const run = (x: number, version: string) =>
        step(at(x), body, { declared: keyed(at(x), version), runId: `${x}${version}` })
      expect((yield* run(1, "v1")).ran).toBe(true)
      expect((yield* run(1, "v2")).ran).toBe(true)
      expect((yield* run(1, "v1")).ran).toBe(false)
      // Text that restates the payload is traced through; an opaque restatement is not.
      expect((yield* run(2, "v1")).ran).toBe(form === "as an object")
    })))
})

describe("what is stored", () => {
  it("is ordinary key1_ entries that leave the ones already there alone", () =>
    stored(Effect.gen(function*() {
      const store = yield* CacheStore.CacheStore
      const existing = {
        keyDigest: yield* deriveKey({ kind: "cache", input: { issue: "#42" } }),
        result: "recorded before",
        meta: { tier: "sealed" },
        createdAtMs: 7,
        recordedRunId: "old",
        recordedEventSeq: 3
      }
      yield* store.put(existing)
      const { key } = yield* step({ issue: {} }, (view) => Object.keys(view.issue))
      const slot = yield* slotKey(yield* family, 0)
      for (const text of [key, slot]) expect(Schema.decodeUnknownSync(StoredKey)(text)).toBe(text)
      expect(yield* store.get(existing.keyDigest)).toEqual(Option.some(existing))
    })))

  it("derives the same keys in every release: frozen vectors", () =>
    stored(Effect.gen(function*() {
      const name = yield* family
      const input = inputOf({ a: { b: [1, 2] }, n: 3 })!
      expect([name, yield* slotKey(name, 0), yield* resultKey(name, [0, [["a", 1]]], input)]).toMatchInlineSnapshot(`
        [
          "key1_b98aa54630667cdbac9fa22796ddfcf89ee46fc307caab6daf62fbd3a666f678",
          "key1_1be45c409e2a807f757a6fcfcf3f2f556040ab665caf3873b7585535ecc9b313",
          "key1_d1269a5f2ffce570c90ffb708aae77657eee59747a731f4d66ea2c5a74b9055f",
        ]
      `)
    })))

  it("costs a rerun, never a wrong answer, when a slot or a result is gone or damaged", () =>
    stored(Effect.gen(function*() {
      const store = yield* CacheStore.CacheStore
      const body = (view: any) => view.a.n
      const first = yield* step({ a: { n: 1 }, b: {} }, body)
      const slot = yield* slotKey(yield* family, 0)
      yield* store.evict(slot)
      expect((yield* step({ a: { n: 1 }, b: { x: 1 } }, body, { runId: "run-2" })).ran).toBe(true)
      expect((yield* step({ a: { n: 1 }, b: { x: 2 } }, body)).ran).toBe(false)
      yield* store.evict(first.key!)
      expect((yield* step({ a: { n: 1 }, b: { x: 3 } }, body, { runId: "run-3" })).ran).toBe(true)
      yield* store.evict(slot)
      yield* store.put({
        keyDigest: slot,
        result: ["not", "a", "shape"],
        meta: {},
        createdAtMs: 0,
        recordedRunId: "other",
        recordedEventSeq: 0
      })
      expect((yield* step({ a: { n: 1 }, b: { x: 4 } }, body, { runId: "run-4" })).ran).toBe(true)
    })))

  it("keeps every shape when many steps of one family learn at once", () =>
    stored(Effect.gen(function*() {
      const names = Array.from({ length: maximumShapes }, (_, index) => `m${index}`)
      const at = (name: string, note: number) => ({ which: { name }, note: { note }, [`${name}s`]: { n: 1 } })
      const body = (view: any) => view[`${view.which.name}s`].n
      yield* Effect.forEach(names, (name) => step(at(name, 0), body, { runId: name }), { concurrency: "unbounded" })
      const again = yield* Effect.forEach(names, (name) => step(at(name, 1), body))
      expect(again.map(({ ran }) => ran)).toEqual(names.map(() => false))
    })))

  it("stops learning at the bound and still answers correctly", () =>
    stored(Effect.gen(function*() {
      const body = (view: any) => view[view.which.name]?.n ?? null
      const at = (index: number, note: number) => ({
        which: { name: `m${index}` },
        [`m${index}`]: { n: index },
        note: { note }
      })
      for (let index = 0; index < maximumShapes + 3; index++) yield* step(at(index, 0), body)
      const again = yield* Effect.forEach(Array.from({ length: maximumShapes + 3 }, (_, index) => index), (index) =>
        step(at(index, 1), body))
      expect(again.map(({ result }) =>
        result
      )).toEqual(again.map((_, index) => index))
      expect(again.filter(({ ran }) => !ran)).toHaveLength(maximumShapes)
    })))
})

describe("why a step ran", () => {
  it("names the reads that changed, and none that did not matter", () =>
    stored(Effect.gen(function*() {
      const body = (view: any) => [view.issue.title, view.files.map((file: any) => file.path), view.gone ?? null]
      const base = { issue: { title: "a", body: "b" }, files: [{ path: "x", size: 1 }] }
      const { key } = yield* step(base, body)
      const why = (payload: Json) => Effect.map(changedSince(key!, inputOf(payload)!), Option.getOrUndefined)
      expect(yield* why(base)).toEqual([])
      expect(yield* why({ ...base, issue: { title: "a", body: "edited" } })).toEqual([])
      expect(yield* why({ ...base, issue: { title: "z", body: "b" } })).toEqual(["/issue/title"])
      expect(yield* why({ ...base, files: [{ path: "y", size: 1 }] })).toEqual(["/files/0/path"])
      expect(yield* why({ ...base, files: [] })).toEqual(["/files"])
      expect(yield* why({ ...base, gone: ["here"] })).toEqual(["/gone"])
      expect(yield* Effect.map(changedSince("key1_unknown", inputOf(base)!), Option.isNone)).toBe(true)
    })))
})

describe("why a step with very many reads ran", () => {
  it("still says that something changed when it cannot say what", () =>
    stored(Effect.gen(function*() {
      const files = Array.from({ length: maximumLeaves + 50 }, (_, index) => ({ path: `${index}` }))
      const { key } = yield* step({ files }, (view) => view.files.map((file: any) => file.path))
      const why = (at: number) =>
        Effect.map(
          changedSince(key!, inputOf({ files: files.map((file, index) => index === at ? { path: "new" } : file) })!),
          Option.getOrUndefined
        )
      expect(yield* why(3)).toEqual(["/files/3/path"])
      expect(yield* why(files.length - 1)).toEqual([""])
      expect(yield* why(-1)).toEqual([])
    })))
})

describe("payloads", () => {
  it("have one document for one canonical JSON, whatever order they were written in", () => {
    const left = inputOf({ b: [{ y: 1, x: -0 }], a: 1, "10": 1, "9": 2 })
    const right = inputOf({ "9": 2, a: 1, "10": 1, b: [{ x: 0, y: 1 }] })
    expect(JSON.stringify(left)).toBe(JSON.stringify(right))
  })

  it("that are not plain JSON are refused rather than approximated", () => {
    class Issue {
      title = "a"
    }
    for (
      const payload of [{ at: new Date(0) }, { issue: new Issue() }, { gone: undefined }, { n: Number.NaN }, {
        f: () => 1
      }]
    ) {
      expect(inputOf(payload)).toBeUndefined()
    }
  })
})
