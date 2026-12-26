/**
 * What an open triage page costs the engine.
 *
 * `node bench/Live.ts <store> <directory> <out.json> [runs]`
 *
 * Makes `store` with `runs` settled runs (20,000 unless given) if it is not there.
 * Settles runs one after another through the real run store (create, claim,
 * settle; one in twenty fails) while a page asks for the causes every 200 ms,
 * the app's own refresh rate, on the engine's own connection. Each approach
 * works on its own copy of `store`, with only its own indexes or tables, and
 * they take turns. `none` has no page and nothing installed.
 */

import * as RunStore from "@smthrs/run-store/RunStore"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import { copyFileSync, existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as IndexedSql from "../src/IndexedSql.ts"
import * as Today from "../src/Today.ts"
import * as Fixture from "./Fixture.ts"
import * as Store from "./Store.ts"

const [, , store, directory, output, runs = "20000"] = process.argv
const approaches = ["none", "today", "sql", "index"] as const
type Approach = typeof approaches[number]
const install: Record<Approach, Store.Options["install"] & {}> = { none: [], today: [], sql: ["indexes"], index: ["causes"] }
const settledPerTurn = 150
const turns = 6
const everyMs = 200
const owner = { hostId: "bench", pid: 1, nonce: "n" }
const messages = await Fixture.provoke(74)

const viewer = (approach: Approach) =>
  Effect.gen(function*() {
    if (approach === "today") return Effect.asVoid(Today.failures)
    if (approach === "sql") return Effect.asVoid((yield* IndexedSql.make(Store.facetPaths)).causes())
    if (approach === "index") return Effect.asVoid((yield* Store.causeIndex()).causes())
    return Effect.void
  })

let next = 0
const settle = (stateBytes: number) =>
  Effect.gen(function*() {
    const runs = yield* RunStore.RunStore
    const id = `live-${next}`
    const failure = next % 20 === 0 ? messages[next % messages.length] : undefined
    next++
    const state = (result?: object) =>
      JSON.stringify({
        version: 1,
        flowName: "shop/db",
        payload: { order: id, region: "us-east", model: "opus", note: "x".repeat(Math.max(0, stateBytes - 300)) },
        ...result
      })
    yield* runs.create(id, state())
    yield* runs.claimAndOwn(id, yield* runs.get(id), owner, Date.now())
    yield* runs.transitionOwned(id, owner, failure === undefined ? "completed" : "failed", state(
      failure === undefined
        ? { result: { _tag: "Complete", exit: { _tag: "Success", value: "done" } } }
        : { failure: { executionId: id, tag: failure.tag, message: failure.message, action: failure.action, attempts: 1, retryable: false } }
    ))
    // The engine yields to the page between runs as it does between steps.
    yield* Effect.yieldNow
  })

const turn = (filename: string, approach: Approach, stateBytes: number) =>
  Store.run(filename, { install: install[approach] }, Effect.gen(function*() {
    const view = yield* viewer(approach)
    yield* view
    const views: Array<number> = []
    const page = yield* Effect.gen(function*() {
      for (;;) {
        yield* Effect.sleep(everyMs)
        const started = performance.now()
        yield* view
        views.push(performance.now() - started)
      }
    }).pipe(Effect.forkChild)
    const each: Array<number> = []
    const started = performance.now()
    for (let index = 0; index < settledPerTurn; index++) {
      const from = performance.now()
      yield* settle(stateBytes)
      each.push(performance.now() - from)
    }
    const perSecond = settledPerTurn / ((performance.now() - started) / 1_000)
    yield* Fiber.interrupt(page)
    return { perSecond, each, views }
  }))

const quantile = (samples: ReadonlyArray<number>, fraction: number) => {
  const sorted = [...samples].sort((left, right) => left - right)
  return Number((sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] ?? 0).toFixed(2))
}

if (!existsSync(store!)) {
  await Store.run(store!, {}, Effect.void)
  Fixture.fill(store!, Number(runs), await Fixture.provoke(1_000))
}
const report: Record<string, unknown> = { settledPerTurn, turns, everyMs }
for (const approach of approaches) {
  copyFileSync(store!, join(directory!, `live-${approach}.db`))
  // Builds what the approach needs before anything is timed.
  await Store.run(join(directory!, `live-${approach}.db`), { install: install[approach] }, Effect.flatten(viewer(approach)))
}
for (const stateBytes of [1_000, 40_000]) {
  const seen = Object.fromEntries(approaches.map((approach) => [approach, { rates: [] as Array<number>, each: [] as Array<number>, views: [] as Array<number> }]))
  for (let round = 0; round < turns; round++) {
    for (let offset = 0; offset < approaches.length; offset++) {
      const approach = approaches[(round + offset) % approaches.length]!
      const { each, perSecond, views } = await turn(join(directory!, `live-${approach}.db`), approach, stateBytes)
      seen[approach]!.rates.push(perSecond)
      seen[approach]!.each.push(...each)
      seen[approach]!.views.push(...views)
    }
  }
  report[`state${stateBytes}`] = Object.fromEntries(approaches.map((approach) => {
    const { each, rates, views } = seen[approach]!
    return [approach, {
      settledPerSecond: { median: quantile(rates, 0.5), min: quantile(rates, 0), max: quantile(rates, 1) },
      settleMs: { median: quantile(each, 0.5), p99: quantile(each, 0.99), max: quantile(each, 1) },
      ...(approach === "none" ? {} : { refreshMs: { median: quantile(views, 0.5), max: quantile(views, 1), samples: views.length } })
    }]
  }))
}
writeFileSync(output!, `${JSON.stringify(report)}\n`)
process.stdout.write(`${JSON.stringify(report)}\n`)
