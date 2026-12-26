/**
 * What observing costs a step, next to what the engine already pays to derive
 * one exact key and look it up. SQLite file on local disk, one process.
 *
 *   node bench/cost.ts
 */

import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import type { Json } from "@smthrs/canonical/BoundedJson"
import { deriveKey } from "@smthrs/keys"
import * as CacheStore from "@smthrs/step-cache/CacheStore"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { find, maximumShapes, record } from "../src/ObservedCache.ts"
import { familyKey, inputOf } from "../src/ObservedKey.ts"
import { observe } from "../src/Observer.ts"
import { layerStore } from "./Workload.ts"

const repeats = 15
const warmup = 5

const payloadOf = (files: number, shape = 0): Json => ({
  which: { name: `m${shape}` },
  ...Object.fromEntries(Array.from({ length: maximumShapes }, (_, index) => [`m${index}`, { n: index }])),
  files: Array.from({ length: files }, (_, index) => ({ path: `src/file-${index}.ts`, text: "0123456789".repeat(8) }))
})

const bodies = {
  "reads 2 members": (view: any) => view[view.which.name].n,
  "reads 1 member of each file": (view: any) => view.files.map((file: any) => file.path).length,
  "reads everything": (view: any) => JSON.stringify(view).length
}

const median = (values: ReadonlyArray<number>) => [...values].sort((a, b) => a - b)[values.length >> 1]!
const show = (values: ReadonlyArray<number>) => {
  const sorted = [...values].sort((a, b) => a - b)
  return `${median(values).toFixed(2)} (${sorted[0]!.toFixed(2)}-${sorted.at(-1)!.toFixed(2)})`
}
const row = (cells: ReadonlyArray<string>) =>
  console.log(cells.map((cell, index) => index < 2 ? cell.padEnd(29) : cell.padStart(23)).join(""))

const program = Effect.gen(function*() {
  const base = yield* CacheStore.CacheStore
  let operations = 0
  const store = CacheStore.CacheStore.of({
    ...base,
    get: (key) => Effect.suspend(() => (operations++, base.get(key))),
    put: (entry) => Effect.suspend(() => (operations++, base.put(entry)))
  })
  const timed = Effect.fnUntraced(function*<A, E, R>(effect: Effect.Effect<A, E, R>) {
    const started = performance.now()
    const value = yield* effect
    return [performance.now() - started, value] as const
  })

  console.log(
    "loadavg",
    readFileSync("/proc/loadavg", "utf8").trim(),
    `${repeats} interleaved repeats, median ms (min-max)`
  )
  row([
    "payload",
    "body",
    "exact key and lookup",
    "observed hit, 1 shape",
    "observe and record",
    "body: view over plain",
    "row bytes"
  ])
  for (const files of [8, 80, 800, 8_000]) {
    for (const [name, body] of Object.entries(bodies)) {
      const payload = payloadOf(files)
      const text = JSON.stringify(payload)
      const family = yield* familyKey({ files, name })
      const times = {
        exact: [] as Array<number>,
        hit: [] as Array<number>,
        record: [] as Array<number>,
        view: [] as Array<number>,
        plain: [] as Array<number>
      }
      let bytes = 0
      for (let repeat = -warmup; repeat < repeats; repeat++) {
        // A fresh family for each record, so it always writes a result and a shape.
        const own = yield* familyKey({ family, repeat })
        const [recording, key] = yield* timed(Effect.gen(function*() {
          const input = inputOf(payload)!
          const observation = observe(input.document)
          const result = body(observation.view) as Json
          return yield* record({ family: own, input, shape: observation.finish(), known: [], result, runId: "bench" })
        }))
        const [exact] = yield* timed(Effect.gen(function*() {
          return yield* store.get(
            yield* deriveKey({ kind: "cache", input: { action: name, idempotencyKey: JSON.stringify(payload) } })
          )
        }))
        const [hit, found] = yield* timed(Effect.suspend(() => find(own, inputOf(payload)!)))
        if (Option.isNone(found.hit)) throw new Error("expected a hit")
        const observation = observe(JSON.parse(text) as Json)
        const [view] = yield* timed(Effect.sync(() => body(observation.view)))
        const [plain] = yield* timed(Effect.sync(() => body(payload)))
        bytes = JSON.stringify(Option.getOrThrow(yield* base.get(Option.getOrThrow(key)))).length
        if (repeat < 0) continue
        times.exact.push(exact)
        times.hit.push(hit)
        times.record.push(recording)
        times.view.push(view)
        times.plain.push(plain)
      }
      row([
        `${(text.length / 1024).toFixed(1)} KiB, ${files} files`,
        name,
        show(times.exact),
        show(times.hit),
        show(times.record),
        `${median(times.view).toFixed(2)} / ${median(times.plain).toFixed(2)}`,
        String(bytes)
      ])
    }
  }

  // The worst case for lookups: a body that has read its input in as many ways
  // as a family may learn, and an input that matches none of them.
  const family = yield* familyKey({ worst: true })
  const body = bodies["reads 2 members"]
  for (let shape = 0; shape < maximumShapes; shape++) {
    const input = inputOf(payloadOf(80, shape))!
    const known = (yield* find(family, input)).shapes
    const observation = observe(input.document)
    const result = body(observation.view) as Json
    yield* record({ family, input, shape: observation.finish(), known, result, runId: "bench" })
  }
  const lookups: Array<readonly [string, Json]> = [
    ["first shape matches", payloadOf(80, 0)],
    [`shape ${maximumShapes} matches`, payloadOf(80, maximumShapes - 1)],
    ["no shape matches", { ...payloadOf(80, 0) as object, m0: { n: -1 } }]
  ]
  console.log(
    `\nlookup with ${maximumShapes} shapes learned, ${
      (JSON.stringify(payloadOf(80)).length / 1024).toFixed(1)
    } KiB payload`
  )
  for (const [name, payload] of lookups) {
    const times: Array<number> = []
    for (let repeat = -warmup; repeat < repeats; repeat++) {
      operations = 0
      const [time] = yield* timed(
        Effect.suspend(() => find(family, inputOf(payload)!)).pipe(Effect.provideService(CacheStore.CacheStore, store))
      )
      if (repeat >= 0) times.push(time)
    }
    console.log(name.padEnd(24), show(times).padStart(20), "ms", String(operations).padStart(4), "store reads")
  }
})

const filename = join(mkdtempSync(join(tmpdir(), "port-4408-cost-")), "cache.db")
await Effect.runPromise(
  program.pipe(Effect.provide(layerStore(filename)), Effect.provide(NodeCrypto.layer), Effect.scoped) as Effect.Effect<
    void
  >
)
