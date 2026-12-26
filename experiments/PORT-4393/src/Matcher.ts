/**
 * The incremental half: one matcher per situation, holding only what the next
 * event could need. An event costs a few comparisons whatever the length of
 * the window and however many events are in it.
 *
 * Every answer depends on event times, never on whether a cell happens to be
 * in memory. That is what lets the engine drop dead cells, and rebuild live
 * ones from the last part of the log.
 */
import { type AnyOf, before, type Event, type Situation, type When } from "./Situation.ts"

/** Answers the first instant of `cron` strictly after `after`. */
export type NextBoundary = (cron: string, timezone: string, after: number) => number

export interface Mark {
  readonly at: number
  readonly id: string
}

/** What a matcher may ask of the engine. */
export interface Port {
  readonly emit: (key: string, anchor: string, at: number, evidence: ReadonlyArray<string>) => void
  /** Calls `due(key, at)` once every event up to `at` has been applied. */
  readonly arm: (key: string, at: number) => void
  readonly next: NextBoundary
}

export interface Matcher {
  /** Which filters set which bit of `bits`. */
  readonly roles: ReadonlyArray<{ readonly bit: number; readonly filters: AnyOf }>
  /** Whether time alone can make it fire. */
  readonly timed: boolean
  /** An event more than this much later than its allowance is ignored. */
  readonly grace: number
  /** How far back the log decides what the matcher holds now. */
  readonly reach: number
  readonly open?: (since: number) => void
  readonly on: (key: string, bits: number, event: Event) => void
  readonly due: (key: string, at: number) => void
  /** Drops the cells nothing has touched since the last call. */
  readonly rotate: () => void
  readonly size: () => number
}

const unlessBit = 1 << 16

/** A map whose cells expire in two generations, so expiry costs nothing per event. */
const makeCells = <Cell>(empty: () => Cell) => {
  let current = new Map<string, Cell>()
  let previous = new Map<string, Cell>()
  return {
    peek: (key: string): Cell | undefined => current.get(key) ?? previous.get(key),
    touch: (key: string): Cell => {
      const live = current.get(key)
      if (live !== undefined) return live
      const older = previous.get(key)
      if (older !== undefined) previous.delete(key)
      const cell = older ?? empty()
      current.set(key, cell)
      return cell
    },
    rotate: (): void => {
      previous = current
      current = new Map()
    },
    size: (): number => current.size + previous.size
  }
}

/** Where `mark` belongs in a sorted list; scans from the end, where it nearly always is. */
const position = (sorted: ReadonlyArray<Mark>, mark: Mark): number => {
  let index = sorted.length
  while (index > 0 && before(mark, sorted[index - 1]!)) index--
  return index
}

const later = (a: Mark | undefined, b: Mark): Mark => a === undefined || before(a, b) ? b : a

const makeCount = (when: Extract<When, { _tag: "Count" }>, port: Port): Matcher => {
  const { atLeast, within } = when
  // Enough neighbours on each side to see every run of `atLeast` a late event joins.
  const kept = 2 * atLeast - 2
  const cells = makeCells(() => ({ recent: [] as Array<Mark>, hot: false, hotThrough: Number.NEGATIVE_INFINITY }))
  return {
    roles: [{ bit: 1, filters: when.of }],
    timed: false,
    grace: within,
    reach: 4 * within,
    on: (key, _bits, event) => {
      const cell = cells.touch(key)
      const { recent } = cell
      const mark: Mark = { at: event.at, id: event.id }
      const at = position(recent, mark)
      recent.splice(at, 0, mark)
      if (at === recent.length - 1) {
        const first = recent[recent.length - atLeast]
        const hot = first !== undefined && first.at >= mark.at - within
        if (hot && !cell.hot) port.emit(key, mark.id, mark.at, recent.slice(-atLeast).map((one) => one.id))
        if (hot) cell.hotThrough = mark.at
        cell.hot = hot
      } else {
        // A late event may complete a burst that nobody saw at the time.
        for (let start = Math.max(0, at - atLeast + 1); start <= Math.min(at, recent.length - atLeast); start++) {
          const last = recent[start + atLeast - 1]!
          if (last.at - recent[start]!.at > within || recent[start]!.at <= cell.hotThrough) continue
          port.emit(key, mark.id, last.at, recent.slice(start, start + atLeast).map((one) => one.id))
          cell.hotThrough = last.at
          if (start + atLeast === recent.length) cell.hot = true
          break
        }
      }
      if (recent.length > kept) recent.shift()
    },
    due: () => {},
    rotate: cells.rotate,
    size: cells.size
  }
}

const makeAbsent = (when: Extract<When, { _tag: "Absent" }>, port: Port): Matcher => {
  const { within } = when
  const cells = makeCells(() => ({
    waiting: [] as Array<Mark>,
    answered: undefined as Mark | undefined,
    armed: -1
  }))
  type Cell = ReturnType<typeof cells.touch>
  // One timer for each key, moved lazily: a busy key does not fill the heap.
  const arm = (key: string, cell: Cell): void => {
    const head = cell.waiting[0]
    if (head === undefined) return
    const deadline = head.at + within
    if (cell.armed !== -1 && cell.armed <= deadline) return
    cell.armed = deadline
    port.arm(key, deadline)
  }
  return {
    roles: [{ bit: 1, filters: when.after }, { bit: 2, filters: when.no }],
    timed: true,
    grace: 2 * within,
    reach: 2 * within,
    on: (key, bits, event) => {
      const cell = cells.touch(key)
      const mark: Mark = { at: event.at, id: event.id }
      // Only a later event answers, so an event that is both answers the ones before it.
      if ((bits & 2) !== 0) {
        cell.waiting.splice(0, position(cell.waiting, mark))
      }
      if ((bits & 1) !== 0 && (cell.answered === undefined || !before(mark, cell.answered))) {
        cell.waiting.splice(position(cell.waiting, mark), 0, mark)
        arm(key, cell)
      }
      if ((bits & 2) !== 0) cell.answered = later(cell.answered, mark)
    },
    due: (key, at) => {
      const cell = cells.peek(key)
      if (cell === undefined || cell.armed !== at) return
      cell.armed = -1
      while (cell.waiting.length > 0 && cell.waiting[0]!.at + within <= at) {
        const mark = cell.waiting.shift()!
        port.emit(key, mark.id, mark.at + within, [mark.id])
      }
      arm(key, cell)
    },
    rotate: cells.rotate,
    size: cells.size
  }
}

const makeSequence = (when: Extract<When, { _tag: "Sequence" }>, port: Port): Matcher => {
  const { within } = when
  const last = when.steps.length - 1
  interface Chain {
    readonly start: Mark
    readonly ids: ReadonlyArray<string>
  }
  // `chains[i]` is the chain through step `i` that started latest: if any
  // chain can still finish inside the window, that one can.
  const cells = makeCells(() => ({
    chains: new Array<Chain | undefined>(last + 1).fill(undefined),
    fired: undefined as string | undefined
  }))
  return {
    roles: [
      ...when.steps.map((filters, index) => ({ bit: 1 << index, filters })),
      { bit: unlessBit, filters: when.unless }
    ],
    timed: false,
    grace: within,
    reach: 2 * within,
    on: (key, bits, event) => {
      const cell = cells.touch(key)
      const { chains } = cell
      const mark: Mark = { at: event.at, id: event.id }
      if ((bits & unlessBit) !== 0) {
        for (let step = 0; step <= last; step++) {
          if (chains[step] !== undefined && before(chains[step]!.start, mark)) chains[step] = undefined
        }
        return
      }
      // Last step first, so one event never stands for two steps.
      for (let step = last; step >= 0; step--) {
        if ((bits & (1 << step)) === 0) continue
        let chain: Chain
        if (step === 0) chain = { start: mark, ids: [mark.id] }
        else {
          const prefix = chains[step - 1]
          if (prefix === undefined || !before(prefix.start, mark) || mark.at - prefix.start.at > within) continue
          chain = { start: prefix.start, ids: [...prefix.ids, mark.id] }
        }
        const held = chains[step]
        if (held === undefined || before(held.start, chain.start)) chains[step] = chain
        if (step === last && cell.fired !== chain.start.id) {
          cell.fired = chain.start.id
          port.emit(key, chain.start.id, mark.at, chain.ids)
        }
      }
    },
    due: () => {},
    rotate: cells.rotate,
    size: cells.size
  }
}

const makeAll = (when: Extract<When, { _tag: "All" }>, port: Port): Matcher => {
  const { within } = when
  const cells = makeCells(() => ({
    latest: new Array<Mark | undefined>(when.of.length).fill(undefined),
    cut: undefined as Mark | undefined,
    completeAt: Number.NEGATIVE_INFINITY
  }))
  return {
    roles: [
      ...when.of.map((filters, index) => ({ bit: 1 << index, filters })),
      { bit: unlessBit, filters: when.unless }
    ],
    timed: false,
    grace: within,
    reach: 3 * within,
    on: (key, bits, event) => {
      const cell = cells.touch(key)
      const { latest } = cell
      const mark: Mark = { at: event.at, id: event.id }
      if ((bits & unlessBit) !== 0) {
        for (let member = 0; member < latest.length; member++) {
          if (latest[member] !== undefined && before(latest[member]!, mark)) {
            latest[member] = undefined
            cell.completeAt = Number.NEGATIVE_INFINITY
          }
        }
        cell.cut = later(cell.cut, mark)
        return
      }
      if (cell.cut !== undefined && before(mark, cell.cut)) return
      let newest = mark.at
      for (let member = 0; member < latest.length; member++) {
        if ((bits & (1 << member)) !== 0) latest[member] = later(latest[member], mark)
        const at = latest[member]?.at
        if (at !== undefined && at > newest) newest = at
      }
      const complete = latest.every((member) => member !== undefined && member.at >= newest - within)
      if (complete && cell.completeAt < newest - within) {
        port.emit(key, mark.id, newest, [...new Set(latest.map((member) => member!.id))])
      }
      cell.completeAt = complete ? newest : Number.NEGATIVE_INFINITY
    },
    due: () => {},
    rotate: cells.rotate,
    size: cells.size
  }
}

const makeOverdue = (when: Extract<When, { _tag: "Overdue" }>, port: Port): Matcher => {
  const { within } = when
  let seen = Number.NEGATIVE_INFINITY
  let armed = -1
  const arm = (after: number): void => {
    armed = port.next(when.cron, when.timezone, after) + within
    port.arm("", armed)
  }
  return {
    roles: [{ bit: 1, filters: when.expected }],
    timed: true,
    grace: within,
    reach: 2 * within,
    open: arm,
    on: (_key, _bits, event) => {
      if (event.at > seen) seen = event.at
    },
    due: (_key, at) => {
      if (at !== armed) return
      const boundary = at - within
      if (seen < boundary) port.emit("", new Date(boundary).toISOString(), at, [])
      arm(boundary)
    },
    rotate: () => {},
    size: () => 1
  }
}

export const makeMatcher = (situation: Situation, port: Port): Matcher => {
  const { when } = situation
  switch (when._tag) {
    case "Count":
      return makeCount(when, port)
    case "Absent":
      return makeAbsent(when, port)
    case "Sequence":
      return makeSequence(when, port)
    case "All":
      return makeAll(when, port)
    case "Overdue":
      return makeOverdue(when, port)
  }
}
