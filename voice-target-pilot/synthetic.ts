/**
 * Synthetic command timings. Every rate below is an assumption, fixed before the first run; none was measured on
 * people. The speaker model labels intent and never calls a policy.
 */
import { type Recording, type Reference, type ScreenEvent, type Target } from "./replay.ts"

export interface Scenario {
  /** Chance of each event during one command window of roughly six seconds. */
  readonly systemFocus: number
  readonly reorder: number
  readonly swapNames: number
  readonly close: number
  readonly revise: number
  readonly append: number
  readonly humanFocus: number
  /** Chance a speaker takes up focus the system moved, once noticed. */
  readonly adoptSystemFocus: number
  /** Chance "this" follows a focus change the speaker makes while speaking. */
  readonly followOwnRefocus: number
  /** Slowest delay before a speaker notices a screen change. */
  readonly maxNoticeMs: number
  /** Chance the speaker means something the event log gives no sign of, such as a pane they only look at. */
  readonly hiddenIntent: number
}

const typical: Scenario = {
  systemFocus: 0.1, reorder: 0.1, swapNames: 0.03, close: 0.02, revise: 0.05, append: 0.5, humanFocus: 0.04,
  adoptSystemFocus: 0.7, followOwnRefocus: 0.5, maxNoticeMs: 700, hiddenIntent: 0,
}
const scaled = (factor: number): Scenario => ({
  ...typical,
  systemFocus: typical.systemFocus * factor, reorder: typical.reorder * factor,
  swapNames: typical.swapNames * factor, close: typical.close * factor, revise: typical.revise * factor,
})

export const scenarios = {
  still: scaled(0),
  calm: scaled(0.2),
  typical,
  busy: scaled(3),
  slowNotice: { ...typical, maxNoticeMs: 1500 },
  hiddenIntent1Percent: { ...typical, hiddenIntent: 0.01 },
} satisfies Record<string, Scenario>
export type ScenarioName = keyof typeof scenarios

/** Mulberry32: integer arithmetic only, so a seed gives the same bytes on every engine. */
const random = (seed: number) => {
  let state = seed >>> 0
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    chance: (p: number) => next() < p,
    int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
  }
}

const NAMES = ["chat", "tests", "diff", "logs", "notes", "preview"]

export const generate = (scenario: Scenario, seed: number, count = 200): ReadonlyArray<Recording> => {
  const rng = random(seed)
  const command = (n: number): Recording => {
    const targets: ReadonlyArray<Target> = NAMES.map((name, i) => ({ id: `t${i}`, name, revision: 1 }))
    const other = (id: string) => {
      const rest = targets.filter((target) => target.id !== id)
      return rest[rng.int(0, rest.length - 1)]!.id
    }
    const focusedId = targets[rng.int(0, 5)]!.id
    const speechStartMs = rng.int(3000, 5000)
    const speechEndMs = speechStartMs + rng.int(600, 3500)
    const dispatchMs = speechEndMs + rng.int(200, 1200)
    const kind = rng.int(1, 100)
    const slot = rng.int(0, 5)
    const reference: Reference = kind <= 60
      ? { kind: "focused" }
      : kind <= 85 ? { kind: "named", name: NAMES[slot]! } : { kind: "ordinal", index: slot }

    const events: Array<ScreenEvent> = []
    const maybe = (chance: number, make: (atMs: number) => ScreenEvent) => {
      if (rng.chance(chance)) events.push(make(rng.int(1, dispatchMs)))
    }
    maybe(scenario.systemFocus, (atMs) => ({ atMs, type: "focus", by: "system", targetId: other(focusedId) }))
    maybe(scenario.humanFocus, (atMs) => ({ atMs, type: "focus", by: "human", targetId: other(focusedId) }))
    // New work moves to the front, as in a list sorted by latest activity.
    let order = targets.map(({ id }) => id)
    maybe(scenario.reorder, (atMs) => {
      const moved = order[rng.int(1, 5)]!
      order = [moved, ...order.filter((id) => id !== moved)]
      return { atMs, type: "order", ids: order }
    })
    let names: Record<string, string> = Object.fromEntries(targets.map(({ id, name }) => [id, name]))
    maybe(scenario.swapNames, (atMs) => {
      const a = rng.int(0, 5), b = (a + rng.int(1, 5)) % 6
      names = { ...names, [`t${a}`]: NAMES[b]!, [`t${b}`]: NAMES[a]! }
      return { atMs, type: "names", names }
    })
    maybe(scenario.revise, (atMs) => ({ atMs, type: "revise", targetId: `t${rng.int(0, 5)}` }))
    maybe(scenario.append, (atMs) => ({ atMs, type: "append", targetId: `t${rng.int(0, 5)}` }))
    // Last and at dispatch, so no later event can name a closed target.
    if (rng.chance(scenario.close)) events.push({ atMs: dispatchMs, type: "close", targetId: `t${rng.int(0, 5)}` })
    events.sort((a, b) => a.atMs - b.atMs)

    // The speaker: what they mean, from what they have noticed. No policy is consulted.
    const noticeMs = rng.int(150, scenario.maxNoticeMs)
    const adopts = rng.chance(scenario.adoptSystemFocus)
    const follows = rng.chance(scenario.followOwnRefocus)
    let attended = focusedId
    let seenOrder = targets.map(({ id }) => id)
    let seenNames: Record<string, string> = Object.fromEntries(targets.map(({ id, name }) => [id, name]))
    for (const event of events) {
      const noticed = event.atMs + noticeMs <= speechStartMs
      if (event.type === "focus") {
        const takesUp = event.by === "system"
          ? noticed && adopts
          : event.atMs <= speechStartMs || (event.atMs <= speechEndMs && follows)
        if (takesUp) attended = event.targetId
      } else if (event.type === "order" && noticed) seenOrder = [...event.ids]
      else if (event.type === "names" && noticed) seenNames = event.names
    }
    let intendedId = reference.kind === "focused"
      ? attended
      : reference.kind === "ordinal"
      ? seenOrder[reference.index]!
      : Object.keys(seenNames).find((id) => seenNames[id] === reference.name)!
    if (rng.chance(scenario.hiddenIntent)) intendedId = other(intendedId)

    return {
      id: `synthetic-${seed}-${n}`, provenance: "synthetic", reference, speechStartMs, speechEndMs, dispatchMs,
      initial: { targets, focusedId }, events, intendedId,
    }
  }
  return Array.from({ length: count }, (_, n) => command(n))
}
