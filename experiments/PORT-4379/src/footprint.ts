/**
 * What a call may read and write, and whether two calls can disturb each
 * other. The shape is the one Smithers tools already declare per call
 * (`effectsFor(input)` in `@smthrs/std`): resource paths, where `/a/**` is
 * `/a` and everything below it.
 *
 * Every doubt widens. A tool that declares nothing, and a pattern this
 * grammar cannot read, both mean "may touch anything", which makes the call a
 * full barrier: it runs alone and in order, exactly as every call does today.
 */

/** `irreversible` marks an effect that must never be repeated once it happened, whatever ran after it. */
export type Tier = "sealed" | "compensable" | "irreversible"

export interface Footprint {
  readonly reads: ReadonlyArray<string>
  readonly writes: ReadonlyArray<string>
  readonly tier?: Tier | undefined
  /** The answer can change without this run doing anything (a build status, the time), so only a crash replays it. */
  readonly external?: boolean | undefined
}

const all = "/**"

/** A call nobody declared: it may read and write everything, and its answer is never reused by another script. */
export const undeclared: Footprint = { reads: [all], writes: [all], external: true }

const readable = (pattern: string): boolean =>
  pattern.startsWith("/") && !pattern.includes("..") && !pattern.includes("//") &&
  !/[*?[\]{}]/.test(pattern.endsWith(all) ? pattern.slice(0, -3) : pattern)

/** Rewrites every unreadable pattern to `/**`. */
export const normalize = (footprint: Footprint): Footprint => ({
  ...footprint,
  reads: footprint.reads.map((pattern) => readable(pattern) ? pattern : all),
  writes: footprint.writes.map((pattern) => readable(pattern) ? pattern : all)
})

/** Whether `outer` contains every resource `inner` names. */
export const covers = (outer: string, inner: string): boolean => {
  if (!outer.endsWith(all)) return outer === inner
  const base = outer.slice(0, -3)
  const target = inner.endsWith(all) ? inner.slice(0, -3) : inner
  return target === base || target.startsWith(`${base}/`)
}

const meets = (left: string, right: string): boolean => covers(left, right) || covers(right, left)

/** Whether any resource could be in both lists. */
export const overlaps = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean =>
  left.some((a) => right.some((b) => meets(a, b)))

/** Whether two calls must keep their issue order: one writes something the other reads or writes. */
export const conflicts = (left: Footprint, right: Footprint): boolean =>
  overlaps(left.writes, right.writes) || overlaps(left.writes, right.reads) || overlaps(left.reads, right.writes)

/** Whether every resource of `inner` lies inside `outer`: what confines a sub-agent to its part of the work. */
export const within = (outer: Footprint, inner: Footprint): boolean =>
  inner.writes.every((path) => outer.writes.some((bound) => covers(bound, path))) &&
  inner.reads.every((path) => [...outer.reads, ...outer.writes].some((bound) => covers(bound, path)))
