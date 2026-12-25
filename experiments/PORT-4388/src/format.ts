/** Turns a checked program's columns into functions from a row to its text. */
import { type Clause, type Column, type Format, parseTemplate, type Program, type Row, type Tone } from "./program.ts"

/** A column, compiled. */
export interface Cell {
  readonly label: string
  readonly align: "start" | "end"
  readonly sort: string | undefined
  /** The text at `now`, in epoch milliseconds. */
  readonly text: (row: Row, now: number) => string
  readonly tone: ((row: Row) => Tone | undefined) | undefined
  /** Whether the text can change while the row does not. */
  readonly ticks: boolean
}

const minute = 60_000
const hour = 60 * minute
const day = 24 * hour

/** Where `toISOString` writes its marks. */
const iso = [
  [4, "-"],
  [7, "-"],
  [10, "T"],
  [13, ":"],
  [16, ":"],
  [19, "."],
  [23, "Z"]
] as const

const digits = (text: string, from: number, count: number): number => {
  let value = 0
  for (let index = from; index < from + count; index++) {
    const digit = text.charCodeAt(index) - 48
    if (digit < 0 || digit > 9) return NaN
    value = value * 10 + digit
  }
  return value
}

/**
 * An instant in epoch milliseconds, or nothing when the field holds none. The
 * shape `toISOString` writes is read directly, ten times faster than
 * `Date.parse`, which reads every other shape.
 */
export const instantOf = (value: unknown): number | undefined => {
  if (typeof value !== "string") return undefined
  if (value.length === 24 && iso.every(([at, mark]) => value[at] === mark)) {
    const year = digits(value, 0, 4)
    const month = digits(value, 5, 2)
    const date = digits(value, 8, 2)
    const hours = digits(value, 11, 2)
    const minutes = digits(value, 14, 2)
    const seconds = digits(value, 17, 2)
    // Dates past the 28th are left to `Date.parse`, which knows how long each month is.
    if (month >= 1 && month <= 12 && date >= 1 && date <= 28 && hours < 24 && minutes < 60 && seconds < 60) {
      // Days since 1970, counted in years that start in March so that a leap day ends one.
      const shifted = month < 3 ? year - 1 : year
      const days =
        365 * shifted +
        Math.floor(shifted / 4) -
        Math.floor(shifted / 100) +
        Math.floor(shifted / 400) +
        Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) +
        date -
        1 -
        719_468
      const ms = days * day + hours * hour + minutes * minute + seconds * 1000 + digits(value, 20, 3)
      if (ms === ms) return ms
    }
  }
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

const span = (ms: number): string => {
  const minutes = Math.max(0, Math.floor(ms / minute))
  const hours = Math.floor(minutes / 60)
  return hours >= 24
    ? `${Math.floor(hours / 24)}d${String(hours % 24).padStart(2, "0")}h`
    : `${hours}h${String(minutes % 60).padStart(2, "0")}m`
}

let date: Intl.DateTimeFormat | undefined
let time: Intl.DateTimeFormat | undefined
let whole: Intl.NumberFormat | undefined

const ago = (then: number, now: number): string => {
  const age = now - then
  if (age < 1000) return "just now"
  if (age < minute) return `${Math.floor(age / 1000)}s ago`
  if (age < hour) return `${Math.floor(age / minute)}m ago`
  if (age < day) {
    const minutes = Math.floor((age % hour) / minute)
    return `${Math.floor(age / hour)}h${minutes === 0 ? "" : ` ${minutes}m`} ago`
  }
  date ??= new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric" })
  time ??= new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" })
  return `${date.format(then)}, ${time.format(then)}`
}

/** A number the way a person reads it: `12,408`. */
export const wholeNumber = (value: number): string => (whole ??= new Intl.NumberFormat()).format(value)

const tokens = (value: number): string =>
  value >= 1_000_000
    ? `${(value / 1_000_000).toFixed(1)}M`
    : value >= 1000
      ? `${Math.round(value / 1000)}k`
      : String(value)

/** A value as plain text, or nothing for null and for anything that is not one value. */
const plain = (value: unknown): string | undefined =>
  typeof value === "string"
    ? value
    : (typeof value === "number" && Number.isFinite(value)) || typeof value === "boolean"
      ? String(value)
      : undefined

/** How a stored value reads, through the program's `words`. */
export const wordOf = (program: Program, field: string, value: unknown): string | undefined => {
  const text = plain(value)
  if (text === undefined) return undefined
  const words = program.words?.[field]
  return words !== undefined && Object.hasOwn(words, text) ? words[text]!.word : text
}

const formatted = (
  program: Program,
  field: string,
  format: Format
): ((row: Row, now: number) => string | undefined) => {
  const number = (show: (value: number) => string) => (row: Row) => {
    const value = row[field]
    return typeof value === "number" && Number.isFinite(value) ? show(value) : undefined
  }
  switch (format) {
    case "plain":
      return (row) => plain(row[field])
    case "word":
      return (row) => wordOf(program, field, row[field])
    case "number":
      return number(wholeNumber)
    case "tokens":
      return number(tokens)
    case "usd":
      return number((value) => `$${value.toFixed(2)}`)
    case "ago":
      return (row, now) => {
        const then = instantOf(row[field])
        return then === undefined ? undefined : ago(then, now)
      }
  }
}

const templated = (program: Program, text: string): ((row: Row, now: number) => string | undefined) => {
  const parsed = parseTemplate(text)
  if (typeof parsed === "string") throw new Error(`unchecked template: ${parsed}`)
  const parts = parsed.map((part) => (typeof part === "string" ? part : formatted(program, part.field, part.format)))
  return (row, now) => {
    let out = ""
    for (const part of parts) {
      const value = typeof part === "string" ? part : part(row, now)
      if (value === undefined) return undefined
      out += value
    }
    return out.trim()
  }
}

const cellOf = (program: Program, column: Column): Cell => {
  const field = column.tone
  const words = field === undefined ? undefined : program.words?.[field]
  const tone =
    words === undefined
      ? undefined
      : (row: Row) => {
          const value = plain(row[field!])
          return value !== undefined && Object.hasOwn(words, value) ? words[value]!.tone : undefined
        }
  const base = { label: column.label, align: column.align ?? ("start" as const), sort: column.sort, tone }
  if (column.span !== undefined) {
    const { from, to } = column.span
    return {
      ...base,
      ticks: true,
      text: (row, now) => {
        for (const name of from) {
          const start = instantOf(row[name])
          if (start !== undefined) return span(((to === undefined ? undefined : instantOf(row[to])) ?? now) - start)
        }
        return "-"
      }
    }
  }
  const texts = typeof column.text === "string" ? [column.text] : (column.text ?? [])
  const alternatives = texts.map((text) => templated(program, text))
  return {
    ...base,
    ticks: texts.some((text) => text.includes("|ago}")),
    text: (row, now) => {
      for (const alternative of alternatives) {
        const text = alternative(row, now)
        if (text !== undefined) return text
      }
      return "-"
    }
  }
}

/** Compiles every column of a checked program. */
export const cells = (program: Program): ReadonlyArray<Cell> => program.columns.map((column) => cellOf(program, column))

/** Compiles conditions into one test: every clause must hold. */
export const test = (clauses: ReadonlyArray<Clause> | undefined): ((row: Row) => boolean) => {
  const compiled = (clauses ?? []).map((clause) =>
    "in" in clause
      ? { field: clause.field, values: new Set<unknown>(clause.in), want: true }
      : { field: clause.field, values: new Set<unknown>(clause.not), want: false }
  )
  return (row) => {
    for (const { field, values, want } of compiled) {
      if (values.has(row[field] ?? null) !== want) return false
    }
    return true
  }
}
