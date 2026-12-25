/**
 * The append-only journal: still the only state a run has.
 *
 * An event's position is its sequence number, and results reach a script in
 * sequence order. That is what makes a parallel run replayable: the journal
 * records the order things finished in, so a replay hands them back in it.
 */
import { appendFileSync, closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync, openSync, readFileSync } from "node:fs"
import type { Json } from "./key.ts"
import type { Outcome } from "./realm.ts"

export interface Observation {
  readonly kind: "shape" | "fuel" | "catalog" | "call_failed" | "script_failed" | "denied"
  readonly message: string
}

/** Why an attempt began. Every one of them re-runs from `base` over what already happened, except `to`. */
export type Why = "start" | "to" | "recovery" | "restart" | "revision"

export interface Attempt {
  readonly t: "attempt"
  readonly scope: string
  readonly why: Why
  readonly script: string
  /** The position this attempt's story starts from: everything since is reusable work, not history. */
  readonly base: number
  /** Resources whose recorded state can no longer be assumed, so only their present state counts. */
  readonly fresh: ReadonlyArray<string>
  /** The version of every tool when this attempt began, so a later change to one is noticed. */
  readonly tools: Readonly<Record<string, string>>
}

/** A write is about to run. If nothing with its key follows, it was in flight when the run died and may have happened. */
export interface Began {
  readonly t: "began"
  readonly scope: string
  readonly key: string
  readonly body: string
  readonly writes: ReadonlyArray<string>
}

export interface Settled {
  readonly t: "settled"
  readonly scope: string
  /** Tool, payload and the writes before it; with the repeat number, its `key`. */
  readonly stem: string
  readonly key: string
  /** Tool name and payload alone. */
  readonly body: string
  readonly tool: string
  /** For a sub-agent: the declaration of every tool its run called. */
  readonly used?: Readonly<Record<string, string>> | undefined
  readonly name: string
  readonly payload: Json
  readonly reads: ReadonlyArray<string>
  readonly writes: ReadonlyArray<string>
  /** Irreversible: never repeated, whatever ran since. */
  readonly once: boolean
  readonly external: boolean
  readonly result: Json
}

export interface Rejected {
  readonly t: "rejected"
  readonly scope: string
  readonly key: string
  /** The failed call's tool and payload, so making it again is recognised as the retry. */
  readonly body: string
  /** What the failed call may have half-written. Empty when it changed nothing. */
  readonly writes: ReadonlyArray<string>
  readonly observation: Observation
}

export type Event =
  | { readonly t: "started"; readonly scope: string; readonly goal: string }
  | { readonly t: "authored"; readonly scope: string; readonly key: string; readonly raw: string }
  | Attempt
  | Began
  | Settled
  | Rejected
  | { readonly t: "ended"; readonly scope: string; readonly outcome: Outcome }

export interface Journal<E = Event> {
  readonly events: ReadonlyArray<E>
  /** Resolves with the event's position once it is durable. */
  readonly append: (event: E) => Promise<number>
}

export const memory = (seed: ReadonlyArray<Event> = []): Journal => {
  const events = [...seed]
  return { events, append: async (event) => events.push(event) - 1 }
}

/** Another process wrote to this journal, so this one's picture of it is wrong. */
export class JournalConflict extends Error {}

/**
 * One JSON line per event, fsynced before it is acknowledged. Events that
 * finish together share one fsync. A line torn by a crash was never
 * acknowledged, so opening the journal cuts it off.
 */
export const file = <E = Event>(path: string): Journal<E> & { readonly close: () => void } => {
  const text = existsSync(path) ? readFileSync(path, "utf8") : ""
  const whole = text.slice(0, text.lastIndexOf("\n") + 1)
  const events: Array<E> = whole.split("\n").filter((line) => line !== "").map((line) => JSON.parse(line))
  const fd = openSync(path, "a")
  let size = Buffer.byteLength(whole)
  if (size !== fstatSync(fd).size) ftruncateSync(fd, size)
  let waiting: Array<{ line: string; at: number; done: (at: number) => void; fail: (error: unknown) => void }> = []
  const flush = (): void => {
    const batch = waiting
    waiting = []
    try {
      if (fstatSync(fd).size !== size) throw new JournalConflict(`${path} was written by another process`)
      const lines = batch.map((entry) => entry.line).join("")
      appendFileSync(fd, lines)
      size += Buffer.byteLength(lines)
      fsyncSync(fd)
      for (const entry of batch) entry.done(entry.at)
    } catch (error) {
      for (const entry of batch) entry.fail(error)
    }
  }
  return {
    events,
    append: (event) =>
      new Promise((done, fail) => {
        const at = events.push(event) - 1
        if (waiting.push({ line: `${JSON.stringify(event)}\n`, at, done, fail }) === 1) setImmediate(flush)
      }),
    close: () => closeSync(fd)
  }
}
