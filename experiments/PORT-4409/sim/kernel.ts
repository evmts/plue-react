/**
 * Today's queue, and the two improvements that keep its kernel, over the simulated world. All three run the real,
 * unchanged kernel of `@smthrs/merge-queue` the way its `Driver` does, and differ only in what stands behind `Ci`:
 *
 * - `today`: `CommandCi` as shipped. A job executes every required check on its tree and the first result stands.
 * - `cached`: the same, with a check command that is a caching runner such as this repository's own `smithers-ci`. A pass
 *   is reused for the same declared inputs; a failure is never cached, and is executed again once (`--reruns 1`, the
 *   default there) or not at all. It needs no change to the package.
 * - `improved`: `src/evidenceCi.ts`.
 */

import type { Config, Event, State } from "../../../packages/smithers/flows/merge-queue/src/Kernel.ts"
import {
  empty,
  fixBriefs,
  isTerminal,
  pushingRun,
  runPruned,
  schedule,
  settlePruned,
  tree,
  wantsCi
} from "../../../packages/smithers/flows/merge-queue/src/Kernel.ts"
import { makeLedger } from "../src/evidence.ts"
import { answers } from "../src/evidenceCi.ts"
import { makeBytes } from "./bytes.ts"
import type { Bytes, Execution, Part, Queue, Workload } from "./world.ts"
import { partOf } from "./world.ts"

export interface Shape {
  readonly maxRuns: number
  readonly maxBatch: number
  /** For `cached`: how often the runner executes a failed check again before it reports the failure. */
  readonly reruns?: 0 | 1
}

const settleFuel = 1024

/** The kernel's `remaining`, with its sort of the whole history done once. */
const orderOf = () => {
  let known: { readonly history: State["history"]; readonly order: ReadonlyArray<number> } | undefined
  return (config: Config, state: State, run: State["runs"][number]): ReadonlyArray<number> => {
    if (known?.history !== state.history) known = { history: state.history, order: schedule(config, state.history) }
    const answered = new Set(run.results.map((result) => result.check))
    return known.order.filter((check) => !answered.has(check))
  }
}

const parts = (entries: ReadonlyArray<{ readonly id: number; readonly rev: number }>): ReadonlyArray<Part> =>
  entries.map((entry) => partOf(entry.id, entry.rev))

const kernel = (
  shape: Shape,
  workload: Workload,
  ci: (
    config: Config,
    state: State
  ) => { readonly executions: ReadonlyArray<Execution>; readonly events: ReadonlyArray<Event> },
  heard: (name: string, passed: boolean, seconds: number) => ReadonlyArray<Event>
): Queue => {
  const config: Config = {
    required: workload.checks.map((_, check) => check),
    maxAttempts: workload.maxAttempts,
    maxBatch: shape.maxBatch,
    maxRuns: shape.maxRuns,
    window: 20,
    // The slowest check's length: with no history the kernel then starts every check, as `CommandCi` does.
    defaultDuration: Math.max(...workload.checks)
  }
  // The history after some runs, so that the first job is already ordered slowest first.
  let state: State = {
    ...empty,
    history: workload.checks.map((duration, check) => ({ check, duration }))
  }
  let news: Array<Event> = []
  const rejected: Array<number> = []
  const advance = (events: ReadonlyArray<Event>): void => {
    const dropped = (before: State, after: State): void => {
      const open = new Set(before.changes.filter((change) => !isTerminal(change.status)).map((change) => change.id))
      for (const change of after.changes) {
        if (change.status._tag === "unmergeable" && open.has(change.id)) rejected.push(change.id)
      }
    }
    state = settlePruned(config, settleFuel, runPruned(config, state, events, dropped), dropped)
  }
  return {
    enqueue: (id) => void news.push({ _tag: "enqueue", id, priority: 0 }),
    foreign: (id) => void news.push({ _tag: "foreign", id }),
    repaired: (id, attempt) => void news.push({ _tag: "fixed", id, attempt }),
    finished: (name, passed, seconds) => void news.push(...heard(name, passed, seconds)),
    orders: () => {
      advance(news)
      news = []
      let wanted = ci(config, state)
      while (wanted.events.length > 0) {
        advance(wanted.events)
        wanted = ci(config, state)
      }
      const pushed = pushingRun(state)
      // The target takes the push at once; the kernel hears of it before it is asked again.
      if (pushed !== undefined) news.push({ _tag: "land", run: pushed.id })
      return {
        executions: wanted.executions,
        tree: pushed === undefined ? undefined : parts(tree(pushed)),
        repairs: fixBriefs(state).map((brief) => ({ id: brief.id, attempt: brief.attempt })),
        rejected: rejected.splice(0)
      }
    }
  }
}

export const today = (shape: Shape) => (_: Bytes, workload: Workload): Queue => {
  const remaining = orderOf()
  return kernel(
    shape,
    workload,
    (config, state) => ({
      events: [],
      executions: state.runs.filter((run) => wantsCi(config, state, run)).flatMap((run) => {
        const on = parts(tree(run))
        return remaining(config, state, run).map((check) => ({
          name: `${run.id}:${check}`,
          check,
          parts: on,
          setup: false
        }))
      })
    }),
    (name, passed, seconds) => {
      const [run, check] = name.split(":").map(Number) as [number, number]
      return [{ _tag: "result", run, check, verdict: passed ? "pass" : "fail", duration: seconds }]
    }
  )
}

export const cached = (shape: Shape) => (bytes: Bytes, workload: Workload): Queue => {
  const content = makeBytes(bytes)
  const passed = new Set<string>()
  const failedOnce = new Set<string>()
  const asked = new Map<string, string>()
  const proposed = new Set<number>()
  const remaining = orderOf()
  const queue = kernel(
    shape,
    workload,
    (config, state) => {
      const events: Array<Event> = []
      const executions: Array<Execution> = []
      content.settle(parts(state.main))
      for (const run of state.runs) {
        if (!wantsCi(config, state, run)) continue
        const on = parts(tree(run))
        const view = content.view(on)
        for (const check of remaining(config, state, run)) {
          const key = view.get(check)!
          if (passed.has(key)) {
            events.push({ _tag: "result", run: run.id, check, verdict: "pass", duration: workload.checks[check]! })
            continue
          }
          const first = `${run.id}:${check}`
          const name = failedOnce.has(first) ? `${first}:again` : first
          asked.set(name, key)
          executions.push({ name, check, parts: on, setup: true })
        }
      }
      const tip = parts(state.main)
      for (const id of proposed) {
        const on = [...tip, partOf(id, 0)]
        const [before, view] = [content.view(tip), content.view(on)]
        for (const [check, key] of view) {
          if (before.get(check) === key || passed.has(key)) continue
          const name = `review ${key}`
          asked.set(name, key)
          executions.push({ name, check, parts: on, setup: true, spare: true })
        }
      }
      return { events, executions }
    },
    (name, ok, seconds) => {
      const key = asked.get(name)!
      if (ok) passed.add(key)
      if (name.startsWith("review")) return []
      const [run, check, again] = name.split(":") as [string, string, string?]
      if (!ok && again === undefined && shape.reruns !== 0) {
        failedOnce.add(name)
        return []
      }
      return [{
        _tag: "result",
        run: Number(run),
        check: Number(check),
        verdict: ok ? "pass" : "fail",
        duration: seconds
      }]
    }
  )
  return reviewed(queue, proposed)
}

/** A queue that hears of changes under review. */
const reviewed = (queue: Queue, proposed: Set<number>): Queue => ({
  ...queue,
  propose: (id) => void proposed.add(id),
  enqueue: (id) => {
    proposed.delete(id)
    queue.enqueue(id)
  }
})

export const improved = (shape: Shape) => (bytes: Bytes, workload: Workload): Queue => {
  const ledger = makeLedger()
  const content = makeBytes(bytes)
  const proposed = new Set<number>()
  const remaining = orderOf()
  const queue = kernel(
    shape,
    workload,
    (config, state) => {
      const events: Array<Event> = []
      const executions = new Map<string, Execution>()
      content.settle(parts(state.main))
      for (const run of state.runs) {
        if (!wantsCi(config, state, run)) continue
        const base = parts(run.base)
        const on = parts(tree(run))
        const open = remaining(config, state, run)
        const { finished, wants } = answers(ledger, content.view(base), content.view(on), open)
        for (const { check, verdict } of finished) {
          events.push({ _tag: "result", run: run.id, check, verdict, duration: workload.checks[check]! })
        }
        for (const { check, key, onTip } of wants) {
          if (!executions.has(key)) executions.set(key, { name: key, check, parts: onTip ? base : on, setup: true })
        }
      }
      // Changes under review collect evidence with idle machines, as in the evidence queue.
      const tip = parts(state.main)
      for (const id of proposed) {
        const on = [...tip, partOf(id, 0)]
        const { wants } = answers(ledger, content.view(tip), content.view(on), config.required)
        for (const { check, key, onTip } of wants) {
          if (!onTip && !executions.has(key)) {
            executions.set(key, { name: key, check, parts: on, setup: true, spare: true })
          }
        }
      }
      return { events, executions: [...executions.values()] }
    },
    (name, passed) => {
      ledger.record(name, passed)
      return []
    }
  )
  return reviewed(queue, proposed)
}
