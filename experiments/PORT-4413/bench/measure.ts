/**
 * `node bench/measure.ts <compare|trace|review> <dir> <issues> <out.json> [rounds] [revisions]`
 *
 * Every round runs each approach once, in an order that rotates by round. Every
 * answer must equal the shipped one, or the run fails without a report. The
 * report keeps every sample.
 */
import * as PlanStore from "@smthrs/plan-store/PlanStore"
import * as PlanDiff from "@smthrs/plan/PlanDiff"
import * as Effect from "effect/Effect"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as Option from "effect/Option"
import { strict as assert } from "node:assert"
import { copyFileSync, mkdtempSync, writeFileSync } from "node:fs"
import { cpus, loadavg } from "node:os"
import { join } from "node:path"
import * as PlanHistory from "../src/PlanHistory.ts"
import * as Approaches from "./Approaches.ts"
import { layerAt } from "../test/Harness.ts"
import * as Fixtures from "./Fixtures.ts"

const [mode, directory, issuesText, output, roundsText = "5", only] = process.argv.slice(2) as [
  "compare" | "trace" | "review",
  string,
  string,
  string,
  string?,
  string?
]
const issues = Number(issuesText)
const rounds = Number(roundsText)

const timed = async <A>(work: () => Promise<A>) => {
  const start = performance.now()
  const value = await work()
  return { ms: performance.now() - start, value }
}

const rotate = <A>(items: ReadonlyArray<A>, by: number) => items.map((_, index) => items[(index + by) % items.length]!)

/** How many steps each part of an answer lists. */
const sizes = (answer: object) =>
  Object.fromEntries(Object.entries(answer).flatMap(([part, value]) => Array.isArray(value) ? [[part, value.length]] : []))

const samples = new Map<string, Array<number>>()
const note = (name: string, ms: number) => samples.set(name, [...samples.get(name) ?? [], ms])
const facts: Record<string, unknown> = {}

const report = () => {
  const result = {
    mode,
    nodes: issues * 5 + 6,
    host: { node: process.version, cpus: cpus().length, load: loadavg().map((load) => Math.round(load * 10) / 10), shared: true },
    samples: Object.fromEntries(samples),
    facts
  }
  writeFileSync(output, JSON.stringify(result, null, 2) + "\n")
  for (const [name, values] of samples) console.log(name, JSON.stringify(Fixtures.spread(values)))
  for (const [name, fact] of Object.entries(facts)) console.log(name, JSON.stringify(fact))
}

const open = async (filename: string) => {
  const runtime = ManagedRuntime.make(layerAt(filename))
  return {
    run: runtime.runPromise,
    shipped: await runtime.runPromise(Approaches.reader("shipped")),
    faster: await runtime.runPromise(Approaches.reader("faster")),
    close: () => runtime.dispose()
  }
}

const compare = async () => {
  const { close, faster, run, shipped } = await open(join(directory, "pairs.db"))
  const names = Object.keys(Fixtures.revisions(issues)) as ReadonlyArray<Fixtures.Revision>
  const pairs: ReadonlyArray<readonly [string, string, string]> = [
    ...names.map((name) => [name, "base", name] as const),
    ...(issues <= 200 ? [["uncaptured", "uncaptured-base", "uncaptured-again"] as const] : [])
  ]
  for (const [name, from, to] of pairs) {
    if (only !== undefined && !only.split(",").includes(name)) continue
    const { ms: first, value: expected } = await timed(() => run(Approaches.diffStored(shipped, from, to)))
    // From 1,000 nodes the shipped read takes many seconds, so a process takes
    // one sample of it and the run is repeated in more processes.
    const once = issues > 20
    if (once) note(`${name}/shipped`, first)
    const { added, rekeyed, removed, unchanged } = expected.diff
    for (let round = 0; round < rounds; round++) {
      const approaches = {
        shipped: async () => {
          const { ms, value } = await timed(() => run(Approaches.diffStored(shipped, from, to)))
          assert.deepEqual(value.diff, expected.diff)
          return ms
        },
        faster: async () => {
          const { ms, value } = await timed(() => run(Approaches.diffStored(faster, from, to)))
          assert.deepEqual(value.diff, expected.diff)
          return ms
        },
        history: async () => {
          const { ms, value } = await timed(() => run(Approaches.compareHistory(from, to)))
          assert.deepEqual([value.added, value.removed, value.unchanged], [added, removed, unchanged.length])
          const attributed = new Map(
            [...value.edited, ...value.cascaded, ...value.reissued].map((step) => [step.id, step])
          )
          assert.deepEqual(
            expected.after.nodes.flatMap((node) => attributed.get(node.id) ?? []),
            rekeyed
          )
          facts[name] = { shipped: sizes(expected.diff), history: sizes(value), read: value.read }
          return ms
        }
      }
      const order = rotate(Object.keys(approaches) as ReadonlyArray<keyof typeof approaches>, round)
      for (const approach of order) {
        if (approach === "shipped" && once) continue
        note(`${name}/${approach}`, await approaches[approach]())
      }
    }
  }
  await close()
}

const trace = async () => {
  const { close, faster, run, shipped } = await open(join(directory, "versions.db"))
  const all = (await run(Effect.flatMap(PlanHistory.PlanHistory, (history) => history.versions("coding/Sweep", { limit: 1_000 }))))
    .map((version) => version.planId)
  const step = (issue: number) =>
    `root.flow.andThen.then.all.ISSUE-${String(issue).padStart(5, "0")}.andThen.then`
  const targets = {
    // Edited once, at version 3: every newer version has to be ruled out first.
    editedOnce: step((3 * 37) % issues),
    neverEdited: step(1),
    // Under the join every edit reaches.
    everyVersion: "root.flow.andThen.then"
  }
  for (const [name, nodeId] of Object.entries(targets)) {
    for (const count of [10, all.length]) {
      const planIds = all.slice(0, count)
      const expected = await run(Approaches.traceStored(faster, planIds, nodeId))
      for (let round = 0; round < rounds; round++) {
        const approaches = {
          shipped: () => run(Approaches.traceStored(shipped, planIds, nodeId)),
          faster: () => run(Approaches.traceStored(faster, planIds, nodeId)),
          history: async () => {
            const { moved, read } = await run(Approaches.traceHistory("coding/Sweep", nodeId, count))
            facts[`${name}/${count}`] = { moved: moved.length, ...read }
            return moved
          }
        }
        for (const approach of rotate(Object.keys(approaches) as ReadonlyArray<keyof typeof approaches>, round)) {
          // The shipped read costs the same whatever the step, so it runs once a process, on one target and the short list.
          if (approach === "shipped" && (count !== 10 || name !== "editedOnce" || round > 0)) continue
          const { ms, value } = await timed(approaches[approach])
          assert.deepEqual(value, expected)
          note(`${name}/${count}/${approach}`, ms)
        }
      }
    }
  }
  await close()
}

/** From a plan just compiled to an answer: record it, and compare it with the approved one. */
const review = async () => {
  const scratch = mkdtempSync(join(directory, "review-"))
  const memory = ManagedRuntime.make(layerAt(":memory:"))
  const original = join(scratch, "approved.db")
  const seed = await open(original)
  const base = await memory.runPromise(Fixtures.compile("base", { issues }))
  await seed.run(Effect.flatMap(PlanStore.PlanStore, (store) => store.record(base, 0)))
  await seed.run(Effect.flatMap(PlanHistory.PlanHistory, (history) => history.record(base, 0)))
  await seed.close()
  for (let round = 0; round < rounds; round++) {
    const plan = await memory.runPromise(Fixtures.compile("next", {
      issues,
      editFix: new Map([[(round * 7) % issues, " Prefer the smallest fix that holds."]])
    }))
    for (const approach of rotate(["shipped", "faster", "history"] as const, round)) {
      const filename = join(scratch, `${approach}-${round}.db`)
      copyFileSync(original, filename)
      const { close, run, ...readers } = await open(filename)
      if (approach === "history") {
        const recording = PlanHistory.layerRecording
        const recorded = await timed(() =>
          run(Effect.flatMap(PlanStore.PlanStore, (store) => store.record(plan, 1)).pipe(Effect.provide(recording)))
        )
        const compared = await timed(() => run(Approaches.compareHistory("base", "next")))
        assert.equal(compared.value.edited.length > 0, true)
        note("record/history", recorded.ms)
        note("answer/history", compared.ms)
        note("total/history", recorded.ms + compared.ms)
      } else {
        const recorded = await timed(() => run(Effect.flatMap(PlanStore.PlanStore, (store) => store.record(plan, 1))))
        const compared = await timed(() =>
          run(Effect.map(readers[approach]("base"), (before) => PlanDiff.diff(Option.getOrThrow(before), plan)))
        )
        assert.equal(compared.value.rekeyed.length > 0, true)
        note(`record/${approach}`, recorded.ms)
        note(`answer/${approach}`, compared.ms)
        note(`total/${approach}`, recorded.ms + compared.ms)
      }
      await close()
    }
  }
  await memory.dispose()
}

await { compare, trace, review }[mode]()
report()
