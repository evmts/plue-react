/**
 * Today's queue for real: the package's own `Driver.round`, unchanged, over its own services.
 *
 * - `today` runs the shipped `CommandCi.layer`: one process per required check on every candidate tree.
 * - `cached` runs the same layer with a check command that is a caching runner (`run-check.ts`).
 * - `improved` runs the same driver and the same kernel over `EvidenceCi` below, which answers from the ledger.
 *
 * The one piece of the package that cannot run here is `JjRepository`, which needs `jj`. `repository` implements the
 * package's `Repository` interface over the plain-file store instead; `JjRepository.target` turns it into the `Target`.
 */

import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Schedule from "effect/Schedule"
import { spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import type { Config, Ending, Job, Letter, Tree } from "../../../packages/smithers/flows/merge-queue/src/index.ts"
import {
  Ci,
  CommandCi,
  Driver,
  empty,
  Endings,
  Fixer,
  Inbox,
  JjRepository,
  sameTree,
  strip
} from "../../../packages/smithers/flows/merge-queue/src/index.ts"
import { makeLedger } from "../src/evidence.ts"
import { answers } from "../src/evidenceCi.ts"
import type { Day, SentBack } from "./people.ts"
import { startDay } from "./people.ts"
import type { Landed, Store } from "./store.ts"

const runner = new URL("./run-check.ts", import.meta.url).pathname
const poll = 20

/** Looks every `poll` milliseconds, as the package's own services do. */
const until = (ready: () => boolean): Effect.Effect<void> =>
  Effect.sync(ready).pipe(Effect.repeat({ until: (yes) => yes, schedule: Schedule.spaced(poll) }), Effect.asVoid)

export interface Report {
  readonly approvedAt: ReadonlyMap<number, number>
  readonly sentBack: ReadonlyArray<SentBack>
  readonly rejected: ReadonlyArray<number>
}

type HandedIn = Pick<Landed, "digest" | "approval">

/** The package's `Repository` over the store. A change is known by its id, its revision and the edits handed in. */
const repository = (store: Store, handedIn: Map<string, HandedIn>): JjRepository.Repository => {
  let settled = 0
  const whole = (): Tree => store.target().flatMap(({ landed }) => landed.map(({ id, rev }) => ({ id, rev })))
  const named = (part: Tree[number]): HandedIn => handedIn.get(`${part.id}.${part.rev}`)!
  const candidate = (tree: Tree, from: number) => {
    const added = strip(whole().slice(settled), tree.slice(settled - from))
    if (added === undefined) return { _tag: "stale" } as const
    let commit = store.target().at(-1)!.tree
    for (const part of added) {
      const next = store.apply(commit, store.change(named(part).digest))
      if (next === undefined) return { _tag: "conflict", part } as const
      commit = next
    }
    return { _tag: "built", commit } as const
  }
  return {
    register: () => Effect.void,
    settle: (count) =>
      Effect.sync(() => {
        settled = Math.max(settled, count)
      }),
    tip: Effect.sync(() => whole().slice(settled)),
    candidate: (tree, from) => Effect.sync(() => candidate(tree, from)),
    advance: (from, to) =>
      Effect.sync(() => {
        const { number } = store.target().at(-1)!
        const built = candidate(to, settled)
        if (!sameTree(whole().slice(settled), from) || built._tag !== "built") return
        const landed = strip(from, to)!.map((part) => ({ ...part, ...named(part) }))
        store.move(number, { tree: built.commit, landed, foreign: false, certificate: undefined, at: Date.now() })
      })
  }
}

/** The improved `Ci`: the shipped contract, answered from evidence. */
const evidenceCi = (store: Store, built: JjRepository.Repository, machines: number) => {
  const ledger = makeLedger()
  const open = new Map<number, { readonly job: Job; readonly base: string; readonly tree: string | undefined }>()
  const known = new Map<number, ReadonlyArray<{ check: number; verdict: "pass" | "fail"; duration: number }>>()
  const running = new Map<string, ChildProcess>()
  const work = (): void => {
    const wants = new Map<string, { readonly tree: string; readonly check: number }>()
    for (const [run, { base, job, tree }] of open) {
      if (tree === undefined) {
        // It does not apply.
        known.set(run, job.checks.map((check) => ({ check, verdict: "fail", duration: 0 })))
        continue
      }
      const said = answers(ledger, store.view(base), store.view(tree), job.checks)
      known.set(run, said.finished.map((each) => ({ ...each, duration: 1 })))
      for (const { check, key, onTip } of said.wants) wants.set(key, { tree: onTip ? base : tree, check })
    }
    for (const [key, child] of running) {
      if (wants.has(key)) continue
      running.delete(key)
      child.kill()
    }
    for (const [key, { check, tree }] of wants) {
      if (running.size >= machines) break
      if (running.has(key)) continue
      const child = spawn(process.execPath, [runner, store.root, tree, String(check), "box"], { stdio: "ignore" })
      running.set(key, child)
      child.on("exit", (code) => {
        if (running.get(key) !== child) return
        running.delete(key)
        if (code !== null) ledger.record(key, code === 0)
        work()
      })
    }
  }
  return Layer.succeed(
    Ci,
    Ci.of({
      reconcile: (jobs) =>
        Effect.gen(function*() {
          for (const run of open.keys()) if (!jobs.some((job) => job.run === run)) open.delete(run)
          for (const job of jobs) {
            const before = open.get(job.run)
            const base = before?.base ?? store.target().at(-1)!.tree
            const made = before === undefined ? yield* built.candidate(job.tree, job.from) : undefined
            if (made?._tag === "stale") continue
            const tree = made?._tag === "built" ? made.commit : before?.tree
            open.set(job.run, { job, base, tree })
          }
          work()
        }),
      progress: (run) =>
        Effect.sync(() =>
          open.has(run) ? { _tag: "running", finished: known.get(run) ?? [] } as const : { _tag: "lost" } as const
        ),
      // `known` holds answers to checks the kernel still asks about, so any answer is news.
      wait: (seen) => until(() => seen.some(({ run }) => !open.has(run) || (known.get(run)?.length ?? 0) > 0))
    })
  )
}

export interface Options {
  readonly shape: { readonly maxRuns: number; readonly maxBatch: number }
  readonly machines: number
  readonly ci: "today" | "cached" | "improved"
  /** `<seed>:<rate>` for `run-check.ts`. */
  readonly flake: string
}

/** Runs the package's driver over one day. */
export const runKernel = async (store: Store, day: Day, options: Options): Promise<Report> => {
  const required = store.checks(store.target()[0]!.tree).map((check) => check.id)
  const config: Config = { required, maxAttempts: 2, ...options.shape, window: 20, defaultDuration: 1 }
  // `CommandCi` gives its processes this process's environment.
  process.env["MQ_FLAKE"] = options.flake
  const letters: Array<Letter> = []
  const handedIn = new Map<string, HandedIn>()
  const briefed = new Set<string>()
  const answered = new Set<string>()
  const endings: Array<Ending> = []

  const people = startDay(store, day, {
    approved: (id, digest, approval) => {
      handedIn.set(`${id}.0`, { digest, approval })
      letters.push({ _tag: "event", event: { _tag: "enqueue", id, priority: 0 } })
    },
    closed: () => void letters.push({ _tag: "close" })
  })
  const inbox = Layer.succeed(
    Inbox,
    Inbox.of({
      since: (cursor) => Effect.sync(() => letters.slice(cursor)),
      wait: (cursor) => until(() => letters.length > cursor)
    })
  )
  // A change that is sent back goes to its author, who hands in the next revision with a new approval.
  const fixer = Layer.succeed(
    Fixer,
    Fixer.of({
      reconcile: (briefs) =>
        Effect.sync(() => {
          for (const { attempt, id, rev } of briefs) {
            const name = `${id}#${attempt}`
            if (briefed.has(name)) continue
            briefed.add(name)
            const { digest } = handedIn.get(`${id}.${rev}`)!
            people.sendBack(id, digest, store.target().at(-1)!.tree, (next, approval) => {
              handedIn.set(`${id}.${rev + 1}`, { digest: next, approval })
              answered.add(name)
            })
          }
        }),
      answer: (id, attempt) =>
        Effect.sync(() => answered.has(`${id}#${attempt}`) ? { _tag: "fixed" } as const : undefined),
      wait: (pending) => until(() => pending.some(({ attempt, id }) => answered.has(`${id}#${attempt}`)))
    })
  )
  const record = Layer.succeed(
    Endings,
    Endings.of({ record: (given) => Effect.sync(() => void endings.push(...given)) })
  )
  const built = repository(store, handedIn)
  const how = options.ci === "today" ? "tree" : "cached"
  const ci = options.ci === "improved" ? evidenceCi(store, built, options.machines) : CommandCi.layer({
    repository: built,
    command: (check, tree) => ({ command: process.execPath, args: [runner, store.root, tree, String(check), how] }),
    poll
  })
  const services = Layer.mergeAll(inbox, fixer, record, JjRepository.target(built, poll), ci).pipe(
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(Logger.layer([]))
  )
  const loop = Effect.gen(function*() {
    let position: Driver.Position & { readonly done?: boolean } = {
      state: empty,
      cursor: 0,
      closed: false,
      ended: [],
      settled: 0
    }
    while (position.done !== true) position = yield* Driver.round(config, position)
  })
  await Effect.runPromise(Effect.scoped(Effect.provide(loop, services)))
  const rejected = endings.filter((ending) => ending.status._tag === "unmergeable").map((ending) => ending.id)
  return { rejected, ...people }
}
