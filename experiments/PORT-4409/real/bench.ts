/**
 * The queues on the same working day of real changes, in real time, with real processes.
 *
 *   node real/bench.ts run <scratch directory> <rows.jsonl> [count]   does the next runs of the schedule
 *   node real/bench.ts judge <rows.jsonl> > <result.json>             judges them and sums up
 *
 * Every run gets a fresh store under the scratch directory (nothing is deleted). Queues take turns, starting with a
 * different one each time. The judge comes after the timing and executes every check on the whole tree of every position
 * of the target, without the ledger and without flakes.
 */

import { spawn } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { quantile } from "../sim/workload.ts"
import { audit } from "./audit.ts"
import type { Report } from "./kernel.ts"
import { runKernel } from "./kernel.ts"
import type { Day } from "./people.ts"
import { startDay } from "./people.ts"
import { serve } from "./queue.ts"
import { accident, day, shop } from "./shop.ts"
import type { Approval, Store } from "./store.ts"
import { openStore } from "./store.ts"

const runner = new URL("./run-check.ts", import.meta.url).pathname
const machines = 20
/** For the three queues with today's kernel: what the simulator found best for them on this day, before any timing. */
const shape = { maxRuns: 4, maxBatch: 2 }
const repeats = 5

export const days: Readonly<Record<"ordinary" | "bad", { readonly day: Day; readonly rate: number }>> = {
  /** 14 changes, one of them broken and two that clash; nothing flakes. */
  ordinary: { day: { changes: day, repairMilliseconds: 1500 }, rate: 0 },
  /** The same, while 2% of executions flake and somebody breaks the target past the queue for 5.4 s. */
  bad: { day: { changes: day, accident, repairMilliseconds: 1500 }, rate: 0.02 }
}

export const freshStore = (root: string, name: string, files: Readonly<Record<string, string>> = shop): Store => {
  let number = 0
  while (existsSync(join(root, `${name}-${number}`))) number++
  mkdirSync(join(root, `${name}-${number}`), { recursive: true })
  const store = openStore(join(root, `${name}-${number}`))
  store.move(-1, { tree: store.save(files), landed: [], foreign: true, certificate: undefined, at: Date.now() })
  return store
}

/** Runs the evidence queue over one day. */
export const runEvidence = async (store: Store, plan: Day, flake: string): Promise<Report> => {
  const handIn = (id: number, digest: string, approval: Approval): void => {
    store.send({ _tag: "propose", id, digest, at: Date.now() })
    store.send({ _tag: "approve", id, approval, at: Date.now() })
  }
  let last = false
  const people = startDay(store, plan, {
    approved: handIn,
    closed: () => {
      last = true
    }
  })
  // The authors watch what comes back to them. Once every change has ended the day is over.
  let read = 0
  const watch = setInterval(() => {
    const outcomes = store.outcomes()
    for (const { digest, id, kind, tree } of outcomes.slice(read)) {
      if (kind === "returned") people.sendBack(id, digest, tree, (next, approval) => handIn(id, next, approval))
    }
    read = outcomes.length
    const ended = new Set([
      ...store.target().flatMap((position) => position.landed.map((entry) => entry.id)),
      ...outcomes.filter((outcome) => outcome.kind === "rejected").map((outcome) => outcome.id)
    ])
    if (!last || !plan.changes.every(({ change }) => ended.has(change.id))) return
    clearInterval(watch)
    store.send({ _tag: "close", at: Date.now() })
  }, 20)
  await serve(store, { machines, flake })
  const rejected = store.outcomes().filter((outcome) => outcome.kind === "rejected").map((outcome) => outcome.id)
  return { rejected, ...people }
}

/** The checks that fail on a whole tree, by tree, executed outside every queue. Equal trees are equal in every store. */
const failures = new Map<string, Promise<ReadonlySet<number>>>()
const failing = (store: Store, tree: string): Promise<ReadonlySet<number>> => {
  const execute = async (): Promise<ReadonlySet<number>> => {
    const failed = new Set<number>()
    const env = { ...process.env, HURRY: "1", MQ_FLAKE: "0:0" }
    const checks = store.checks(tree).map((check) => check.id)
    const work = async (): Promise<void> => {
      for (let id = checks.pop(); id !== undefined; id = checks.pop()) {
        const child = spawn(process.execPath, [runner, store.root, tree, String(id), "tree"], { env, stdio: "ignore" })
        if (await new Promise((resolve) => child.on("exit", resolve)) !== 0) failed.add(id)
      }
    }
    await Promise.all([work(), work()])
    return failed
  }
  const known = failures.get(tree) ?? execute()
  failures.set(tree, known)
  return known
}
const worse = async (store: Store, before: string, after: string): Promise<boolean> => {
  const [old, now] = [await failing(store, before), await failing(store, after)]
  return [...now].some((check) => !old.has(check))
}
/** Moves by the queue after which a check fails that passed before. */
export const regressions = async (store: Store): Promise<number> => {
  let count = 0
  const target = store.target()
  for (const [index, position] of target.entries()) {
    if (!position.foreign && await worse(store, target[index - 1]!.tree, position.tree)) count++
  }
  return count
}

interface Row {
  readonly day: keyof typeof days
  readonly queue: string
  readonly store: string
  /** Milliseconds from approval to landing, by change; `null` when it never landed. */
  readonly waits: ReadonlyArray<number | null>
  readonly rejected: ReadonlyArray<number>
  readonly sentBack: Report["sentBack"]
}

const kernels = ["today", "cached", "improved"] as const
const queues = [...kernels, "evidence"] as const
const schedule = Array.from(
  { length: repeats },
  (_, repeat) =>
    (["ordinary", "bad"] as const).flatMap((name) =>
      queues.map((_, turn) => ({ name, repeat, queue: queues[(turn + repeat) % queues.length]! }))
    )
).flat()
const readRows = (path: string): ReadonlyArray<Row> =>
  existsSync(path) ? readFileSync(path, "utf8").split("\n").slice(0, -1).map((line) => JSON.parse(line)) : []

const run = async (scratch: string, path: string, count: number): Promise<void> => {
  // Every check is a process. What they all load is compiled once, for every queue alike.
  process.env["NODE_COMPILE_CACHE"] ??= join(scratch, "compiled")
  const done = readRows(path).length
  for (const { name, queue, repeat } of schedule.slice(done, done + count)) {
    const { day: plan, rate } = days[name]
    const flake = `${repeat + 1}:${rate}`
    const store = freshStore(scratch, `${name}-${queue}`)
    const { approvedAt, rejected, sentBack } = queue === "evidence"
      ? await runEvidence(store, plan, flake)
      : await runKernel(store, plan, { shape, machines, ci: queue, flake })
    const landedAt = new Map(
      store.target().flatMap(({ at, foreign, landed }) => foreign ? [] : landed.map(({ id }) => [id, at] as const))
    )
    const waits = plan.changes.map(({ change: { id } }) =>
      landedAt.has(id) ? landedAt.get(id)! - approvedAt.get(id)! : null
    )
    appendFileSync(path, `${JSON.stringify({ day: name, queue, store: store.root, waits, rejected, sentBack })}\n`)
  }
}

const judge = async (path: string): Promise<void> => {
  const rows = readRows(path)
  const table = []
  for (const name of ["ordinary", "bad"] as const) {
    for (const queue of queues) {
      const mine = rows.filter((row) => row.day === name && row.queue === queue)
      const counts = {
        landed: 0,
        rejected: 0,
        sentBack: 0,
        wronglySentBack: 0,
        targetMadeWorse: 0,
        executions: 0
      }
      let problems = 0
      for (const row of mine) {
        const store = openStore(row.store)
        counts.landed += row.waits.filter((wait) => wait !== null).length
        counts.rejected += row.rejected.length
        counts.sentBack += row.sentBack.length
        for (const { digest, tree } of row.sentBack) {
          // Rightly sent back when it does not apply, or makes a check fail that passes without it.
          const next = store.apply(tree, store.change(digest))
          if (next !== undefined && !await worse(store, tree, next)) counts.wronglySentBack++
        }
        counts.targetMadeWorse += await regressions(store)
        for (const key of readdirSync(join(row.store, "luck"))) {
          counts.executions += readdirSync(join(row.store, "luck", key)).length
        }
        if (queue === "evidence") problems += audit(store).length
      }
      const seconds = (share: number): string =>
        mine.map((row) => {
          const wait = quantile(row.waits.map((each) => each ?? Infinity), share)
          return wait === Infinity ? "never" : (wait / 1000).toFixed(1)
        }).join(" ")
      table.push({
        day: name,
        queue,
        runs: mine.length,
        ...counts,
        ...(queue === "evidence" ? { auditProblems: problems } : {}),
        medianWaitSeconds: seconds(0.5),
        longestWaitSeconds: seconds(1)
      })
    }
  }
  const lines = table.map((row) => JSON.stringify(row)).join(",\n")
  process.stdout.write(
    `{"machines":${machines},"maxRuns":${shape.maxRuns},"maxBatch":${shape.maxBatch},"table":[\n${lines}\n]}\n`
  )
}

if (process.argv[1] === import.meta.filename) {
  const [mode, from, path, count] = process.argv.slice(2)
  if (mode === "run") await run(from!, path!, Number(count ?? Infinity))
  else await judge(from!)
}
