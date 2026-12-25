/**
 * What a call is, when its name no longer depends on where it sat.
 *
 * The original names a call by link, script digest and ordinal. That name is
 * lost the moment the script changes, and a script changes whenever a step
 * fails. Here a call is named by what it did: the tool, the payload, and the
 * writes before it that it could have seen. Three things follow.
 *
 *  - A rewritten script that repeats finished work gets the receipts back.
 *  - Calls that cannot disturb each other have the same names in any order,
 *    so they can run at once and still replay exactly.
 *  - A changed tool renames only the calls it made, so only those run again.
 *
 * ## The rules
 *
 * Every script runs as an *attempt* with a `base`: the journal position its
 * story starts from. A recovery, a revision and a restart keep the base of
 * the attempt they replace, so the script runs as if from there, over work
 * that has already happened. `to(next)` moves the base to now.
 *
 *  1. Same tool, payload and visible writes: return what the journal holds,
 *     unless the answer can change on its own.
 *  2. The same write, already done, and nothing it read or wrote disturbed
 *     since: return its receipt. An irreversible one is returned regardless.
 *  3. Otherwise run it, after every earlier call it conflicts with.
 *
 * A finished write this script has not repeated is a *leftover*, and so is a
 * write that failed or was running when the process died and has not been
 * retried, because it may have half-happened. If the script was told
 * something a leftover has since put in doubt, it may not act on it: the
 * attempt restarts, reading those resources as they are now. A call that
 * fails twice has its resources read afresh from then on.
 *
 * Both the engine and the improved original use this file, so what differs
 * between them is the loop around it and nothing else.
 */
import { type Footprint, normalize, overlaps, undeclared } from "./footprint.ts"
import type { Attempt, Event, Settled } from "./journal.ts"
import { digest, type Json } from "./key.ts"

/** The part of a tool that says what a call to it is. */
export interface Declared {
  readonly name: string
  readonly description: string
  readonly capabilities?: ReadonlyArray<string> | undefined
  /** What this exact call may touch. Leave it out and the call runs alone, in order, as every call does today. */
  readonly effects?: ((payload: any) => Footprint) | undefined
}

export interface Entry<E extends Event = Event> {
  readonly at: number
  readonly event: E
}

/** A change to the world, in the order this script's story tells it. */
interface Write {
  readonly at: number
  readonly id: string
  readonly writes: ReadonlyArray<string>
  readonly body: string
  /** Absent when the call failed or never answered, so what it changed is unknown. */
  readonly done?: Settled | undefined
}

export interface Planned<T extends Declared> {
  readonly tool: T
  readonly payload: Json
  readonly footprint: Footprint
  readonly stem: string
  readonly key: string
  readonly body: string
  /** Irreversible: never repeated, whatever ran since. */
  readonly once: boolean
  /** Give this to the outside service: the same after a crash and after a rewrite. */
  readonly id: string
}

export type Plan<T extends Declared> =
  | { readonly record: Entry<Settled> }
  | { readonly live: Planned<T> }
  | { readonly restart: true }

export interface Story {
  /** Decides one call. Calls must be planned in the order the script issued them. */
  readonly plan: <T extends Declared>(tool: T, payload: Json) => Plan<T>
  /** Resources the script was told something about that is no longer certain. While there are any, it may change nothing. */
  readonly doubted: () => ReadonlyArray<string>
}

export type Versions = Readonly<Record<string, string>>

export const versionsOf = (tools: Iterable<Declared>): Versions =>
  Object.fromEntries(
    [...tools].map(({ capabilities, description, name }) => [
      name,
      digest({ name, description, capabilities: capabilities ?? null }).slice(0, 16)
    ])
  )

export const footprintOf = (tool: Declared, payload: Json): Footprint => {
  try {
    return normalize(tool.effects?.(payload) ?? undeclared)
  } catch {
    // A payload the tool cannot describe touches everything.
    return undeclared
  }
}

export const clip = (text: string, size: number): string => text.length > size ? `${text.slice(0, size)}…` : text

/** What the calls that failed more than once since `base` write: retrying them as they were did not help. */
export const unreliable = (log: ReadonlyArray<Entry>, base: number): ReadonlyArray<string> => {
  const failed = new Set<string>()
  const found = new Set<string>()
  for (const { at, event } of log) {
    if (at < base || event.t !== "rejected" || event.body === "") continue
    if (failed.has(event.body)) event.writes.forEach((path) => found.add(path))
    failed.add(event.body)
  }
  return [...found]
}

/** Tells the next author what already happened, newest last, within a bounded share of its context. */
export const receipts = (log: ReadonlyArray<Entry>, base: number): ReadonlyArray<string> =>
  log.flatMap(({ at, event }) =>
    at >= base && event.t === "settled" && event.writes.length > 0
      ? [`[done] ${event.name} ${clip(JSON.stringify(event.payload), 160)} -> ${clip(JSON.stringify(event.result), 80)}`]
      : []
  ).slice(-64)

/** Opens the story of one attempt over everything its scope has journaled. */
export const open = (
  scope: string,
  log: ReadonlyArray<Entry>,
  { at: startedAt, event: { base, fresh } }: Entry<Attempt>,
  versions: Versions
): Story => {
  const records = new Map<string, Entry<Settled>>()
  /** What earlier attempts saw, whichever time they looked. */
  const looks = new Map<string, Entry<Settled>>()
  /** The writes in this script's story so far; the names of later calls are made from them. */
  const story: Array<Write> = []
  /** What earlier attempts did to the world since `base`. */
  const inherited: Array<Write> = []
  const repeats = new Map<string, number>()
  const count = (key: string): number => {
    const n = repeats.get(key) ?? 0
    repeats.set(key, n + 1)
    return n
  }
  /** Writes that began and never answered. A later try that failed answers only for itself; one that settled, for all. */
  const unanswered = new Map<string, Array<number>>()
  for (const { at, event } of log) {
    if (event.t === "began") unanswered.set(event.key, [...unanswered.get(event.key) ?? [], at])
    else if (event.t === "settled") unanswered.delete(event.key)
    else if (event.t === "rejected") unanswered.get(event.key)?.pop()
  }
  for (const { at, event } of log) {
    if (event.t === "began" && !unanswered.get(event.key)?.includes(at)) continue
    if (event.t === "settled") {
      if (at < base) count(event.stem)
      else if (at > startedAt || !event.external) records.set(event.key, { at, event })
      if (at >= base && at < startedAt && !event.external && event.writes.length === 0) {
        looks.set(event.stem, { at, event })
      }
    }
    if ((event.t !== "settled" && event.t !== "rejected" && event.t !== "began") || event.writes.length === 0) continue
    const done = event.t === "settled" ? event : undefined
    const change: Write = { at, id: done?.key ?? `unknown:${at}`, writes: event.writes, body: event.body, done }
    if (at < base) {
      story.push(change)
      if (done !== undefined) count(done.body)
    } else if (at < startedAt) inherited.push(change)
  }
  const leftovers = new Set(inherited)
  /** Receipts no call has claimed yet. An irreversible one stays claimable even after something read its effect. */
  const unclaimed = new Set(inherited)
  /** What this script was told from the journal, and when that was true. */
  const told: Array<{ readonly at: number; readonly about: ReadonlyArray<string> }> = []
  /** Whether a leftover puts something the script was told in doubt. */
  const doubts = (left: Write): boolean =>
    told.some(({ at, about }) => at < left.at && overlaps(about, left.writes))
  const upToDate = (record: Settled): boolean =>
    record.tool === versions[record.name] &&
    Object.entries(record.used ?? {}).every(([name, version]) => versions[name] === version)

  const plan = <T extends Declared>(tool: T, payload: Json): Plan<T> => {
    const { name } = tool
    const footprint = footprintOf(tool, payload)
    const { reads, writes } = footprint
    const touches = [...reads, ...writes]
    const once = writes.length > 0 && footprint.tier === "irreversible"
    const body = digest({ name, payload })
    const nameIt = (alsoSeen: ReadonlyArray<Write> = []): { stem: string; key: string } => {
      const seen = [...story, ...alsoSeen].filter((change) => overlaps(change.writes, touches)).map(({ id }) => id)
      const stem = digest({ body, tool: versions[name], seen: seen.sort() })
      return { stem, key: digest({ stem, nth: repeats.get(stem) ?? 0 }) }
    }
    const claim = (at: number): Write | undefined => {
      const change = inherited.find((left) => left.at === at)
      if (change !== undefined) {
        leftovers.delete(change)
        unclaimed.delete(change)
      }
      return change
    }
    const include = (changes: ReadonlyArray<Write>): void => {
      for (const change of changes) {
        leftovers.delete(change)
        story.push(change)
      }
    }
    const take = (record: Entry<Settled>, stem: string): Plan<T> => {
      const change = claim(record.at)
      if (writes.length > 0) {
        story.push(change ?? { at: record.at, id: record.event.key, writes, body, done: record.event })
        count(body)
      }
      count(stem)
      // Nothing reads an irreversible effect back, so it is never in doubt.
      if (!once) told.push({ at: record.at, about: touches })
      return { record }
    }
    const live = (stem: string, key: string): Plan<T> => {
      const nth = writes.length > 0 ? count(body) : 0
      if (writes.length > 0) story.push({ at: Infinity, id: key, writes, body })
      count(stem)
      const id = once ? digest({ scope, body, nth }) : key
      return { live: { tool, payload, footprint, stem, key, body, once, id } }
    }

    // Making a failed call again settles what it left in doubt.
    for (const left of leftovers) if (left.done === undefined && left.body === body) leftovers.delete(left)

    // 1. The same call, with the same writes before it. Looking twice at the same thing is one look.
    if (!overlaps(touches, fresh)) {
      const { stem, key } = nameIt()
      const record = records.get(key) ?? (writes.length === 0 ? looks.get(stem) : undefined)
      if (record !== undefined) {
        if (upToDate(record.event)) return take(record, stem)
        // A sub-agent that used a tool since changed: resume it under its own name and let it redo only that.
        claim(record.at)
        return live(stem, key)
      }
    }
    // 2. The same write, already done and undisturbed.
    const receipt = writes.length === 0 ? undefined : inherited.find((left) =>
      left.done?.body === body && unclaimed.has(left) &&
      (left.done.once || (leftovers.has(left) && !left.done.external && upToDate(left.done) &&
        !inherited.some((later) => later.at > left.at && overlaps(later.writes, touches))))
    )
    if (receipt?.done !== undefined) {
      // It happened on top of these, so they are part of this script's story now.
      const beneath = once
        ? []
        : [...leftovers].filter((left) => left.at < receipt.at && overlaps(left.writes, touches))
      if (beneath.some(doubts)) return { restart: true }
      include(beneath)
      return take({ at: receipt.at, event: receipt.done }, nameIt().stem)
    }
    // 3. It has to run, on top of whatever leftovers it touches. Looking at them does not make them this script's.
    const touched = [...leftovers].filter((left) => overlaps(left.writes, touches))
    if (writes.length > 0) {
      if (touched.some(doubts)) return { restart: true }
      include(touched)
    }
    const { stem, key } = nameIt(writes.length === 0 ? touched : [])
    const record = records.get(key)
    return record !== undefined && upToDate(record.event) ? take(record, stem) : live(stem, key)
  }
  return { plan, doubted: () => [...leftovers].filter(doubts).flatMap((left) => left.writes) }
}
