/**
 * Evidence: what a check's verdict is about.
 *
 * `@smthrs/merge-queue` ties a verdict to a whole tree. Here it is about the exact bytes a check can read. A **view**
 * gives the key of those bytes for every required check on one tree, and the **ledger** remembers verdicts by key,
 * whichever tree, change or moment they came from.
 *
 * Everything that decides whether the target may move is in this file. The planner (`queue.ts`) can be wrong and only
 * waste time.
 */

/** The digest of everything one check can read on one tree. */
export type Key = string

/** For one tree: the key of every required check, by check. */
export type View = ReadonlyMap<number, Key>

/** What the ledger knows about one key. `unconfirmed` is a failure that has not been seen twice. */
export type Verdict = "pass" | "fail" | "unconfirmed" | "unknown"

/** How often a key has passed and failed. */
export interface Entry {
  readonly passes: number
  readonly fails: number
}

/** The remembered verdicts, by key. */
export interface Ledger {
  readonly record: (key: Key, passed: boolean) => void
  readonly entry: (key: Key) => Entry
  readonly verdict: (key: Key) => Verdict
}

const nothing: Entry = { passes: 0, fails: 0 }

/**
 * A ledger. The same bytes that failed and passed are a flaky check, not a broken change, so one pass settles a key as
 * passing; a failure counts only once it has been seen `confirmations` times with no pass.
 */
export const makeLedger = (confirmations = 2, entries: Iterable<readonly [Key, Entry]> = []): Ledger => {
  const known = new Map<Key, Entry>(entries)
  return {
    record: (key, passed) => {
      const { fails, passes } = known.get(key) ?? nothing
      known.set(key, passed ? { passes: passes + 1, fails } : { passes, fails: fails + 1 })
    },
    entry: (key) => known.get(key) ?? nothing,
    verdict: (key) => {
      const { fails, passes } = known.get(key) ?? nothing
      if (passes > 0) return "pass"
      return fails === 0 ? "unknown" : fails >= confirmations ? "fail" : "unconfirmed"
    }
  }
}

/** The checks that read something different on the two trees. A check only one of them requires differs. */
export const differing = (from: View, to: View): ReadonlyArray<number> => {
  const checks: Array<number> = []
  for (const [check, key] of to) if (from.get(check) !== key) checks.push(check)
  for (const check of from.keys()) if (!to.has(check)) checks.push(check)
  return checks
}

/** Why each check allows a landing: it passed on these bytes, or the landing does not change what it reads. */
export type Ground = "passed" | "unchanged"

/** The written justification of one landing: one line for every required check of the new tree. */
export type Certificate = ReadonlyArray<{ readonly check: number; readonly key: Key; readonly ground: Ground }>

/**
 * The landing rule, and the only door to the target: every check that reads something new on the next tree has passed
 * on exactly those bytes. From it follow the two promises a person cares about:
 *
 * - a green target stays green: each check passed on the bytes it now reads, or still reads the bytes it passed on;
 * - a red target never gets worse: no check goes from passing to failing, so a broken tip does not stop, blame or
 *   excuse changes that have nothing to do with it.
 *
 * A tree that drops a required check is refused, so no change can remove its own judge. `undefined` when the tree may
 * not land.
 */
export const certify = (ledger: Pick<Ledger, "verdict">, tip: View, next: View): Certificate | undefined => {
  const lines: Array<Certificate[number]> = []
  for (const check of tip.keys()) if (!next.has(check)) return undefined
  for (const [check, key] of next) {
    if (tip.get(check) === key) lines.push({ check, key, ground: "unchanged" })
    else if (ledger.verdict(key) === "pass") lines.push({ check, key, ground: "passed" })
    else return undefined
  }
  return lines
}
