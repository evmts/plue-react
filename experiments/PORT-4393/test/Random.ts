/** Small random histories, dense in ties and boundary cases, from a printed seed. */
import type { Row } from "../src/Engine.ts"
import type { NextBoundary } from "../src/Matcher.ts"
import * as Situation from "../src/Situation.ts"

/** mulberry32: enough randomness for test data, and the same everywhere. */
export const random = (seed: number) => {
  let state = seed >>> 0
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
  const below = (n: number): number => Math.floor(next() * n)
  return { next, below, pick: <A>(items: ReadonlyArray<A>): A => items[below(items.length)]! }
}
export type Random = ReturnType<typeof random>

/** A test calendar: the "expression" is a period in milliseconds. */
export const everyMs: NextBoundary = (cron, _timezone, after) => (Math.floor(after / Number(cron)) + 1) * Number(cron)

const filter = (r: Random): Situation.Filter =>
  r.below(4) === 0 ? { type: r.pick(["a", "b"]), where: { big: r.below(2) === 0 } } : { type: r.pick(["a", "b", "c"]) }
const filters = (r: Random, least: number): ReadonlyArray<Situation.Filter> =>
  Array.from({ length: least + r.below(2) }, () => filter(r))

export const situations = (r: Random, lateness: number): ReadonlyArray<Situation.Situation> => {
  const within = () => 1 + r.below(14)
  const several = <A>(least: number, make: () => A): Array<A> => Array.from({ length: least + r.below(3) }, make)
  const some = [
    Situation.count(filters(r, 1), 2 + r.below(3), within()),
    Situation.absent(filters(r, 1), filters(r, 1), within()),
    Situation.quiet(filters(r, 1), within(), r.below(2) === 0 ? ["x"] : []),
    Situation.sequence(several(1, () => filters(r, 1)), within(), r.below(2) === 0 ? ["x"] : []),
    Situation.all(several(2, () => filters(r, 1)), within(), r.below(2) === 0 ? ["x"] : []),
    Situation.overdue(filters(r, 1), String(2 + r.below(9)), "UTC", within())
  ]
  return some.map((when, index) =>
    Situation.make({
      id: `${when._tag}-${index}`,
      flowId: "flow",
      by: when._tag === "Overdue" ? [] : ["key"],
      lateness,
      when
    })
  )
}

/** Event rows in arrival order, each delayed by less than `maxDelay`. */
export const history = (r: Random, size: number, span: number, maxDelay: number): Array<Row & { kind: "event" }> => {
  const ids = Array.from({ length: size }, (_, index) => ({ index, order: r.next() })).sort((a, b) => a.order - b.order)
  return ids.map(({ index }) => {
    const at = r.below(span)
    return {
      kind: "event" as const,
      now: at + r.below(maxDelay),
      event: {
        id: `e${String(index).padStart(3, "0")}`,
        type: r.pick(["a", "a", "b", "b", "c", "x"]),
        at,
        data: { key: r.pick(["k1", "k2"]), big: r.below(2) === 0 }
      }
    }
  }).sort((a, b) => a.now - b.now)
}
