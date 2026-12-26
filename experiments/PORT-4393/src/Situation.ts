/**
 * What a person declares: "start this flow when this happens, or fails to
 * happen". A situation is plain JSON, like a stored trigger, so it can live in
 * a manifest row or a database column. Nothing here reads a clock.
 */

export type Scalar = string | number | boolean | null

/** One thing that happened. `at` is when it happened, not when it arrived. */
export interface Event {
  readonly id: string
  readonly type: string
  readonly at: number
  readonly data: Readonly<Record<string, Scalar>>
}

/** Events of one type, narrowed to the fields named in `where`. */
export interface Filter {
  readonly type: string
  readonly where?: Readonly<Record<string, Scalar>> | undefined
}

/** Any one of these filters. */
export type AnyOf = ReadonlyArray<Filter>

/**
 * The five shapes. Every window is in milliseconds, and `within` includes its
 * last instant.
 *
 * - `Count`: at least `atLeast` events within the window. Fires once per
 *   burst, then again only after an event that found the count below the line.
 * - `Absent`: an `after` event with no later `no` event within the window.
 *   Naming the same filter twice is "it went quiet".
 * - `Sequence`: the steps in order, from first to last within the window, with
 *   no `unless` between them. Fires once per first step.
 * - `All`: every member within the window, in any order, with no `unless`
 *   since. Fires when the set becomes complete.
 * - `Overdue`: the expected event did not come between a cron boundary and the
 *   end of the window after it.
 */
export type When =
  | { readonly _tag: "Count"; readonly of: AnyOf; readonly atLeast: number; readonly within: number }
  | { readonly _tag: "Absent"; readonly after: AnyOf; readonly no: AnyOf; readonly within: number }
  | {
    readonly _tag: "Sequence"
    readonly steps: ReadonlyArray<AnyOf>
    readonly unless: AnyOf
    readonly within: number
  }
  | { readonly _tag: "All"; readonly of: ReadonlyArray<AnyOf>; readonly unless: AnyOf; readonly within: number }
  | {
    readonly _tag: "Overdue"
    readonly expected: AnyOf
    readonly cron: string
    readonly timezone: string
    readonly within: number
  }

export interface Situation {
  readonly id: string
  readonly flowId: string
  /** The fields that tell one subject from another: one pull request, one branch. */
  readonly by: ReadonlyArray<string>
  /**
   * How late an event may arrive and still count at its own time. The answer
   * is exact when every delay is below it, and it is the price in latency. 0
   * answers on arrival.
   */
  readonly lateness: number
  readonly when: When
}

/** One flow start a situation asks for. `id` is the idempotency key. */
export interface Start {
  readonly id: string
  readonly situation: string
  readonly flowId: string
  readonly key: string
  /** The instant the situation became true, in event time. */
  readonly at: number
  /** The events that made it true. */
  readonly evidence: ReadonlyArray<string>
}

export class SituationError extends Error {
  readonly code = "invalid_situation"
  readonly path: string
  constructor(path: string, message: string) {
    super(`${path}: ${message}`)
    this.path = path
  }
}

export const seconds = (n: number): number => n * 1_000
export const minutes = (n: number): number => n * 60_000
export const hours = (n: number): number => n * 3_600_000

type FilterInput = string | Filter | ReadonlyArray<string | Filter>

const anyOf = (input: FilterInput): AnyOf =>
  (Array.isArray(input) ? input as ReadonlyArray<string | Filter> : [input as string | Filter])
    .map((one) => typeof one === "string" ? { type: one } : one)

export const event = (type: string, where?: Filter["where"]): Filter => where === undefined ? { type } : { type, where }

export const count = (of: FilterInput, atLeast: number, within: number): When => ({
  _tag: "Count",
  of: anyOf(of),
  atLeast,
  within
})
export const absent = (after: FilterInput, no: FilterInput, within: number): When => ({
  _tag: "Absent",
  after: anyOf(after),
  no: anyOf(no),
  within
})
/** `of` happened, then nothing like it (and none of `orAfter`) for the window. */
export const quiet = (of: FilterInput, within: number, orAfter: FilterInput = []): When =>
  absent(of, [...anyOf(of), ...anyOf(orAfter)], within)
export const sequence = (steps: ReadonlyArray<FilterInput>, within: number, unless: FilterInput = []): When => ({
  _tag: "Sequence",
  steps: steps.map(anyOf),
  unless: anyOf(unless),
  within
})
export const all = (of: ReadonlyArray<FilterInput>, within: number, unless: FilterInput = []): When => ({
  _tag: "All",
  of: of.map(anyOf),
  unless: anyOf(unless),
  within
})
export const overdue = (expected: FilterInput, cron: string, timezone: string, within: number): When => ({
  _tag: "Overdue",
  expected: anyOf(expected),
  cron,
  timezone,
  within
})

const maxSteps = 16

/** Refuses a declaration that could never mean what it says. */
export const make = (input: {
  readonly id: string
  readonly flowId: string
  readonly by?: string | ReadonlyArray<string>
  readonly lateness?: number
  readonly when: When
}): Situation => {
  const fail = (path: string, message: string): never => {
    throw new SituationError(path, message)
  }
  const { when } = input
  const by = typeof input.by === "string" ? [input.by] : input.by ?? []
  const lateness = input.lateness ?? 0
  if (input.id.length === 0) fail("id", "must not be empty")
  if (input.flowId.length === 0) fail("flowId", "must not be empty")
  if (!Number.isSafeInteger(lateness) || lateness < 0) fail("lateness", "must be whole milliseconds, 0 or more")
  if (!Number.isSafeInteger(when.within) || when.within < 1) fail("when.within", "must be at least 1 millisecond")
  const named = (path: string, filters: AnyOf): void => {
    if (filters.length === 0) fail(path, "must name an event")
  }
  switch (when._tag) {
    case "Count":
      named("when.of", when.of)
      if (!Number.isInteger(when.atLeast) || when.atLeast < 2 || when.atLeast > 1_000) {
        fail("when.atLeast", "must be a whole number from 2 to 1000")
      }
      break
    case "Absent":
      named("when.after", when.after)
      named("when.no", when.no)
      break
    case "Sequence":
      if (when.steps.length < 1 || when.steps.length > maxSteps) fail("when.steps", `must have 1 to ${maxSteps} steps`)
      when.steps.forEach((step, index) => named(`when.steps.${index}`, step))
      break
    case "All":
      if (when.of.length < 2 || when.of.length > maxSteps) fail("when.of", `must have 2 to ${maxSteps} members`)
      when.of.forEach((member, index) => named(`when.of.${index}`, member))
      break
    case "Overdue":
      named("when.expected", when.expected)
      if (by.length > 0) fail("by", "a schedule has one subject; declare one situation for each")
      break
  }
  return { id: input.id, flowId: input.flowId, by, lateness, when }
}

/** Whether `filters` accept `event`. */
export const accepts = (filters: AnyOf, event: Event): boolean =>
  filters.some((filter) => filter.type === event.type && matchesWhere(filter.where, event.data))

/** Whether `data` holds every field of `where`, by value and type. */
export const matchesWhere = (where: Filter["where"], data: Event["data"]): boolean => {
  if (where === undefined) return true
  for (const field in where) if (data[field] !== where[field]) return false
  return true
}

/**
 * The subject an event is about, or `undefined` when it lacks a field: such an
 * event is about nobody and takes part in nothing. Values compare as text.
 */
export const subject = (by: ReadonlyArray<string>, data: Event["data"]): string | undefined => {
  if (by.length === 0) return ""
  if (by.length === 1) {
    const value = data[by[0]!]
    return value === undefined || value === null ? undefined : String(value)
  }
  const values: Array<string> = []
  for (const field of by) {
    const value = data[field]
    if (value === undefined || value === null) return undefined
    values.push(String(value))
  }
  return JSON.stringify(values)
}

/** The total order of what happened: time, then id. */
export const before = (
  a: { readonly at: number; readonly id: string },
  b: { readonly at: number; readonly id: string }
): boolean => a.at < b.at || (a.at === b.at && a.id < b.id)
