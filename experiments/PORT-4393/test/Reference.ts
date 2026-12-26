/**
 * What each shape means, written as directly as possible and as slowly as it
 * likes. It shares no code with the matcher: it sorts the whole history and
 * asks each definition about every event.
 */
import { accepts, type AnyOf, before, type Event, type Situation, subject } from "../src/Situation.ts"
import type { NextBoundary } from "../src/Matcher.ts"

export interface Fired {
  readonly situation: string
  readonly key: string
  readonly at: number
  readonly anchor: string
}

export const reference = (
  situations: ReadonlyArray<Situation>,
  history: ReadonlyArray<Event>,
  window: { readonly since: number; readonly until: number; readonly next: NextBoundary }
): Array<Fired> => {
  const sorted = [...history].sort((a, b) => before(a, b) ? -1 : 1)
  const fired: Array<Fired> = []
  for (const situation of situations) {
    const { by, id, lateness, when } = situation
    // A window is over only once its last instant has passed.
    const until = window.until - lateness
    const keys = new Map<string, Array<Event>>()
    for (const event of sorted) {
      const key = subject(by, event.data)
      if (key === undefined || event.at > until) continue
      keys.set(key, [...(keys.get(key) ?? []), event])
    }
    const fire = (key: string, at: number, anchor: string) => fired.push({ situation: id, key, at, anchor })
    if (when._tag === "Overdue") {
      const seen = sorted.filter((event) => accepts(when.expected, event)).map((event) => event.at)
      let boundary = window.next(when.cron, when.timezone, window.since)
      for (; boundary + when.within < until; boundary = window.next(when.cron, when.timezone, boundary)) {
        const end = boundary + when.within
        if (!seen.some((at) => at >= boundary && at <= end)) fire("", end, new Date(boundary).toISOString())
      }
      continue
    }
    for (const [key, events] of keys) {
      switch (when._tag) {
        case "Count": {
          const mine = events.filter((event) => accepts(when.of, event))
          const reached = (index: number): boolean =>
            mine.filter((other, at) => at <= index && other.at >= mine[index]!.at - when.within).length >= when.atLeast
          mine.forEach((event, index) => {
            if (reached(index) && !(index > 0 && reached(index - 1))) fire(key, event.at, event.id)
          })
          break
        }
        case "Absent": {
          for (const event of events) {
            if (!accepts(when.after, event) || event.at + when.within >= until) continue
            const answered = events.some((other) =>
              before(event, other) && other.at <= event.at + when.within && accepts(when.no, other)
            )
            if (!answered) fire(key, event.at + when.within, event.id)
          }
          break
        }
        case "Sequence": {
          const stops = (event: Event) => accepts(when.unless, event)
          // Whether `steps[index..]` can follow `from`, ending exactly at `end`.
          const follows = (from: Event, index: number, end: Event): boolean =>
            index === when.steps.length
              ? from === end
              : events.some((event) =>
                before(from, event) && !before(end, event) && !stops(event) && step(event, when.steps[index]!) &&
                follows(event, index + 1, end)
              )
          let previous: Event | undefined
          for (const end of events) {
            if (stops(end) || !step(end, when.steps.at(-1)!)) continue
            const start = events.filter((event) =>
              !before(end, event) && end.at - event.at <= when.within && !stops(event) &&
              step(event, when.steps[0]!) && follows(event, 1, end) &&
              !events.some((other) => stops(other) && before(event, other) && before(other, end))
            ).at(-1)
            if (start === undefined) continue
            if (start !== previous) fire(key, end.at, start.id)
            previous = start
          }
          break
        }
        case "All": {
          const relevant = events.filter((event) =>
            accepts(when.unless, event) || when.of.some((member) => accepts(member, event))
          )
          const complete = (index: number): boolean => {
            const now = relevant[index]!
            if (accepts(when.unless, now)) return false
            const past = relevant.slice(0, index + 1)
            const cut = past.findLastIndex((event) => accepts(when.unless, event))
            return when.of.every((member) =>
              past.some((event, at) => at > cut && accepts(member, event) && event.at >= now.at - when.within)
            )
          }
          relevant.forEach((event, index) => {
            if (!complete(index)) return
            const still = index > 0 && complete(index - 1) && relevant[index - 1]!.at >= event.at - when.within
            if (!still) fire(key, event.at, event.id)
          })
          break
        }
      }
    }
  }
  return fired
}

const step = (event: Event, filters: AnyOf): boolean => accepts(filters, event)

/** One line for each start, sorted, so two answers compare as sets that may hold a line twice. */
export const lines = (fired: ReadonlyArray<Omit<Fired, "anchor">>): Array<string> =>
  fired.map(({ at, key, situation }) => `${situation} ${key} ${at}`).sort()
