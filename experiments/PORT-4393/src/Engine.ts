/**
 * Situations over a log. The engine is a pure function of the rows it is
 * given: no clock, no I/O, no timers of its own. The live host, a restart, a
 * new situation and a backtest all call the same three methods, so they cannot
 * disagree.
 *
 * Time moves by `now`, the instant a row was written. An event is applied once
 * `now` has passed its own time by the situation's `lateness`, in the order
 * things happened; a deadline is due once every event up to it is applied.
 */
import { makeMatcher, type Matcher, type NextBoundary } from "./Matcher.ts"
import { before, type Event, type Filter, matchesWhere, type Situation, type Start, subject } from "./Situation.ts"

/** One row of the log, in the order they were written. `now` never goes back. */
export type Row =
  | { readonly kind: "event"; readonly now: number; readonly event: Event }
  /** The host was down. Deadlines wait until `until`, for senders to deliver what they kept. */
  | { readonly kind: "resume"; readonly now: number; readonly until: number }
  /** The host acted on time alone. */
  | { readonly kind: "tick"; readonly now: number }

export interface Options {
  readonly next: NextBoundary
  readonly onStart: (start: Start) => void
  /** Where a situation's schedule begins: its registration, or the start of a backtest. */
  readonly since: (situation: Situation) => number
}

interface Queued {
  readonly at: number
  readonly id: string
  readonly event: Event
  /** How far past its allowance the event was when it arrived. */
  readonly overdueBy: number
}

interface Timer {
  readonly at: number
  readonly id: string
  readonly unit: Unit
  readonly key: string
}

interface Unit {
  readonly situation: Situation
  readonly matcher: Matcher
  /** When its cells next expire by one generation. */
  rotateAt: number
}

interface Route {
  readonly unit: Unit
  readonly tests: Array<{ readonly bit: number; readonly where: Filter["where"] }>
}

/** Situations that share an allowance, and so share one ordered queue. */
interface Lane {
  readonly lateness: number
  readonly timed: boolean
  readonly units: Array<Unit>
  readonly routes: Map<string, Array<Route>>
  readonly events: Heap<Queued>
  readonly timers: Heap<Timer>
  rotateAt: number
}

class Heap<A extends { readonly at: number; readonly id: string }> {
  private readonly items: Array<A> = []
  get size(): number {
    return this.items.length
  }
  peek(): A | undefined {
    return this.items[0]
  }
  push(item: A): void {
    const { items } = this
    let index = items.length
    while (index > 0) {
      const parent = (index - 1) >> 1
      if (!before(item, items[parent]!)) break
      items[index] = items[parent]!
      index = parent
    }
    items[index] = item
  }
  pop(): A {
    const { items } = this
    const top = items[0]!
    const moved = items.pop()!
    if (items.length === 0) return top
    let index = 0
    for (;;) {
      let child = 2 * index + 1
      if (child >= items.length) break
      if (child + 1 < items.length && before(items[child + 1]!, items[child]!)) child++
      if (!before(items[child]!, moved)) break
      items[index] = items[child]!
      index = child
    }
    items[index] = moved
    return top
  }
}

/** How much of the log, before its last row, decides what an engine holds. */
export const reach = (situations: ReadonlyArray<Situation>, next: NextBoundary): number =>
  situations.reduce((longest, situation) => {
    const matcher = makeMatcher(situation, { emit: () => {}, arm: () => {}, next })
    return Math.max(longest, matcher.reach + situation.lateness + 1)
  }, 0)

export class Engine {
  private readonly lanes = new Map<string, Lane>()
  private now = Number.NEGATIVE_INFINITY
  /** The clock deadlines run on. It stands still while a resumed host waits for senders. */
  private deadlineClock = Number.NEGATIVE_INFINITY
  private holdUntil = Number.NEGATIVE_INFINITY
  /** Events that arrived too long after their time to take part in some situation. */
  ignored = 0

  constructor(situations: ReadonlyArray<Situation>, options: Options) {
    for (const situation of situations) this.add(situation, options)
  }

  private add(situation: Situation, options: Options): void {
    const { flowId, id, lateness } = situation
    const matcher = makeMatcher(situation, {
      next: options.next,
      arm: (key, at) => lane.timers.push({ at, id: `${id}\u0000${key}`, unit, key }),
      emit: (key, anchor, at, evidence) =>
        options.onStart({
          // A schedule's key is spelled as `Scheduler.idempotencyKey` spells it.
          id: situation.when._tag === "Overdue" ? `${id}:${anchor}` : JSON.stringify([id, key, anchor]),
          situation: id,
          flowId,
          key,
          at,
          evidence
        })
    })
    const unit: Unit = { situation, matcher, rotateAt: Number.NEGATIVE_INFINITY }
    const name = `${lateness}/${matcher.timed}`
    const lane: Lane = this.lanes.get(name) ?? {
      lateness,
      timed: matcher.timed,
      units: [],
      routes: new Map(),
      events: new Heap(),
      timers: new Heap(),
      rotateAt: Number.NEGATIVE_INFINITY
    }
    this.lanes.set(name, lane)
    lane.units.push(unit)
    for (const { bit, filters } of matcher.roles) {
      for (const filter of filters) {
        const routes = lane.routes.get(filter.type) ?? []
        lane.routes.set(filter.type, routes)
        let route = routes.find((one) => one.unit === unit)
        if (route === undefined) routes.push(route = { unit, tests: [] })
        route.tests.push({ bit, where: filter.where })
      }
    }
    matcher.open?.(options.since(situation))
  }

  /** Applies one row of the log. */
  apply(row: Row): void {
    switch (row.kind) {
      case "event":
        return this.ingest(row.event, row.now)
      case "resume":
        return this.resume(row.now, row.until)
      case "tick":
        return this.advance(row.now)
    }
  }

  /**
   * One thing happened. Everything already due happens first, so the answer
   * does not depend on how promptly the host woke up for a deadline.
   */
  ingest(event: Event, now: number): void {
    this.advance(now)
    // A sender's fast clock cannot put an event in the future.
    const happened = event.at <= this.now ? event : { ...event, at: this.now }
    for (const lane of this.lanes.values()) {
      if (!lane.routes.has(event.type)) continue
      const watermark = this.watermark(lane)
      lane.events.push({ at: happened.at, id: event.id, event: happened, overdueBy: watermark - happened.at })
      if (happened.at <= watermark) this.drain(lane)
    }
  }

  /** Time passed. */
  advance(now: number): void {
    if (now > this.now) this.now = now
    if (this.now >= this.holdUntil) this.deadlineClock = this.now
    for (const lane of this.lanes.values()) this.drain(lane)
  }

  /**
   * The host is back. An absence seen from a host that was down is not an
   * absence, so deadlines stand still until `until`; events that need no
   * deadline still act on arrival.
   */
  resume(now: number, until: number): void {
    this.holdUntil = Math.max(this.holdUntil, until)
    this.advance(now)
  }

  /** When to call `advance` next, or `undefined` when only an event can matter. */
  nextDue(): number | undefined {
    let soonest = Number.POSITIVE_INFINITY
    for (const lane of this.lanes.values()) {
      const at = Math.min(lane.events.peek()?.at ?? Infinity, (lane.timers.peek()?.at ?? Infinity) + 1) + lane.lateness
      soonest = Math.min(soonest, lane.timed && at !== Infinity ? Math.max(at, this.holdUntil) : at)
    }
    return soonest === Number.POSITIVE_INFINITY ? undefined : soonest
  }

  /** The clock deadlines run on, which a restart needs to know how far back to read. */
  clock(): number {
    return this.deadlineClock
  }

  /** Subjects held in memory now. */
  size(): number {
    let total = 0
    for (const lane of this.lanes.values()) for (const unit of lane.units) total += unit.matcher.size()
    return total
  }

  private watermark(lane: Lane): number {
    return (lane.timed ? this.deadlineClock : this.now) - lane.lateness
  }

  private drain(lane: Lane): void {
    const watermark = this.watermark(lane)
    const { events, timers } = lane
    for (;;) {
      const event = events.peek()
      const timer = timers.peek()
      // An event at the very instant of a deadline is still in time, so a
      // deadline is due only once that instant has passed.
      if (event !== undefined && event.at <= watermark && (timer === undefined || event.at <= timer.at)) {
        this.deliver(lane, events.pop())
      } else if (timer !== undefined && timer.at < watermark) {
        timers.pop()
        timer.unit.matcher.due(timer.key, timer.at)
      } else break
    }
    if (watermark >= lane.rotateAt) this.rotate(lane, watermark)
  }

  private rotate(lane: Lane, watermark: number): void {
    lane.rotateAt = Number.POSITIVE_INFINITY
    for (const unit of lane.units) {
      if (watermark >= unit.rotateAt) {
        unit.matcher.rotate()
        unit.rotateAt = watermark + unit.matcher.reach + 1
      }
      lane.rotateAt = Math.min(lane.rotateAt, unit.rotateAt)
    }
  }

  private deliver(lane: Lane, queued: Queued): void {
    const { event } = queued
    for (const { tests, unit } of lane.routes.get(event.type)!) {
      let bits = 0
      for (const { bit, where } of tests) {
        if ((bits & bit) === 0 && matchesWhere(where, event.data)) bits |= bit
      }
      if (bits === 0) continue
      const key = subject(unit.situation.by, event.data)
      if (key === undefined) continue
      if (queued.overdueBy > unit.matcher.grace) this.ignored++
      else unit.matcher.on(key, bits, event)
    }
  }
}

/**
 * What these situations would have started over a log. This is the live path
 * with nobody listening, so a backtest of the log a host wrote answers exactly
 * the starts that host made.
 */
export const backtest = (
  situations: ReadonlyArray<Situation>,
  rows: Iterable<Row>,
  options: { readonly next: NextBoundary; readonly since: number; readonly until?: number }
): Array<Start> => {
  const starts: Array<Start> = []
  const engine = new Engine(situations, {
    next: options.next,
    since: () => options.since,
    onStart: (start) => starts.push(start)
  })
  for (const row of rows) engine.apply(row)
  if (options.until !== undefined) engine.advance(options.until)
  return starts
}
