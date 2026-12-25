/**
 * Fills a throwaway store with settled runs shaped like the ones the engine
 * writes (`demo/Demo.ts` produces the originals): state, failure, origin,
 * retry and parent edges, with the real tables' own triggers and constraints
 * running. Failures carry provoked messages from `Corpus.ts`, so every failed
 * run's true cause is known.
 *
 * Extending a store keeps what is in it: `fill(db, 20_000)` after
 * `fill(db, 2_000)` adds 18,000 runs.
 */

import { DatabaseSync } from "node:sqlite"
import * as Corpus from "./Corpus.ts"

export interface Shape {
  /** Roughly how long each run's stored state is, in bytes. */
  readonly stateBytes: number
  /** One run in this many fails. */
  readonly failEvery: number
  /** One failed run in this many has been retried. */
  readonly retryEvery: number
  /** One run in this many is started by another run, and does not count. */
  readonly childEvery: number
  /** Give every failed run a message no other has: the worst case for a fingerprint. */
  readonly unique?: boolean
}

export const everyday: Shape = { stateBytes: 1_000, failEvery: 20, retryEvery: 3, childEvery: 10 }

export const regions = ["us-east", "us-west", "eu-west", "ap-south"]
export const models = ["opus", "sonnet", "haiku"]
/** The one cause that only ever happens in one region: what `explain` must find. */
export const regional = { label: "database is down", region: "eu-west" }

const start = 1_780_000_000_000
const minute = 60_000

export interface Labelled extends Corpus.Occurrence {
  readonly cause: string
}

/** Real messages with their causes, made once and reused. */
export const provoke = (count: number, seed = 7): Promise<ReadonlyArray<Labelled>> =>
  Corpus.withServer(async (port) => {
    const random = Corpus.random(seed)
    const families = [...Corpus.development, ...Corpus.heldOut]
    const made: Array<Labelled> = []
    for (let index = 0; index < count; index++) {
      const family = families[index % families.length]!
      made.push({ ...await family.make(random, port), cause: family.label })
    }
    return made
  })

const flowOf = (action: string) => `shop/${action.split("/")[0]}`

/** Runs `use` in one transaction, or none if it throws. */
const transaction = (db: DatabaseSync, use: () => void) => {
  db.exec("BEGIN IMMEDIATE")
  use()
  db.exec("COMMIT")
}

/** Grows the store to `runs` settled runs beyond children and retries. Returns how many were added. */
export const fill = (
  filename: string,
  runs: number,
  messages: ReadonlyArray<Labelled>,
  shape: Shape = everyday
): number => {
  const db = new DatabaseSync(filename)
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA synchronous = OFF")
  const { n: have } = db.prepare("SELECT COUNT(*) AS n FROM flows_runs WHERE run_id GLOB 'run-*'").get() as { n: number }
  const flows = [...new Set(messages.map(({ action }) => flowOf(action)))]
  const insert = db.prepare(`INSERT INTO flows_runs
    (run_id, status, created_at_ms, started_at_ms, finished_at_ms, parent_run_id, state_json, lineage_id, round_ordinal)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`)
  const add = (
    id: string,
    at: number,
    flow: string,
    region: string,
    random: Corpus.Random,
    options: { failure?: Labelled; parent?: string; retryOf?: string }
  ) => {
    const { failure, parent, retryOf } = options
    const payload = {
      order: id,
      region,
      model: random.pick(models),
      note: "x".repeat(Math.max(0, shape.stateBytes - (failure === undefined ? 330 : 700)))
    }
    const state = {
      version: 1,
      flowName: flow,
      payload,
      capabilityCeilings: [],
      onParentExit: "cancel",
      result: {
        _tag: "Complete",
        exit: failure === undefined
          ? { _tag: "Success", value: "done" }
          : { _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: failure.tag, message: failure.message } }] }
      },
      origin: { door: random.pick(["cli", "app", "schedule"]), actor: random.pick(["person", "agent"]), admittedAtMs: at },
      ...(retryOf === undefined ? {} : { retryFrom: { source: retryOf, step: "Charge", boundaries: [] } }),
      ...(failure === undefined ? {} : {
        failure: {
          executionId: id,
          tag: failure.tag,
          message: failure.message,
          action: failure.action,
          nodeId: "root.flow.then",
          attempts: 1,
          retryable: false
        }
      })
    }
    insert.run(id, failure === undefined ? "completed" : "failed", at, at, at + 2_000, parent ?? null, JSON.stringify(state), id)
  }
  for (let from = have; from < runs; from += 5_000) {
    transaction(db, () => {
      for (let index = from; index < Math.min(runs, from + 5_000); index++) {
        const random = Corpus.random(index + 1)
        const id = `run-${String(index).padStart(7, "0")}`
        const at = start + index * minute
        const failing = index % shape.failEvery === shape.failEvery - 1
        const which = Math.floor(index / shape.failEvery)
        const made = failing ? messages[which % messages.length]! : undefined
        const failure = made === undefined || shape.unique !== true
          ? made
          : { ...made, message: Array.from({ length: 6 }, () => random.text(9, "abcdefghijklmnopqrstuvwxyz")).join(" ") }
        const flow = failure === undefined ? random.pick(flows) : flowOf(failure.action)
        const region = failure?.cause === regional.label ? regional.region : random.pick(regions)
        add(id, at, flow, region, random, failure === undefined ? {} : { failure })
        if (index % shape.childEvery === 0) add(`child-${id}`, at + 1, "shop/child", region, random, { parent: id })
        if (failing && which % shape.retryEvery === 0) add(`retry-${id}`, at + 30_000, flow, region, random, { retryOf: id })
      }
    })
  }
  db.close()
  return Math.max(0, runs - have)
}

/** The true cause of every failed run `fill` adds, by run. */
export const truth = (
  runs: number,
  messages: ReadonlyArray<Labelled>,
  shape: Shape = everyday
): ReadonlyMap<string, string> => {
  const causes = new Map<string, string>()
  for (let index = shape.failEvery - 1; index < runs; index += shape.failEvery) {
    causes.set(`run-${String(index).padStart(7, "0")}`, messages[Math.floor(index / shape.failEvery) % messages.length]!.cause)
  }
  return causes
}
